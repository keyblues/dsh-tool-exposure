import { createHash } from 'node:crypto';
import { SOURCE_ID_PATTERN, MAX_MATCH_ITEM_LENGTH, MAX_MATCH_TOTAL_LENGTH, isObject, splitMatch, matchTooLong } from '../policy.js';
import { name, ROW_ID, optionalService, httpError, TAG } from './services.js';

/**
 * 角色 id 来自 preset registry（registry 只要求 trim 非空，z.string()），因此写入侧
 * 必须接受任何合法 roster id（大写、点、下划线、空格、非 ASCII 都可能），否则页面
 * 只要出现一个自定义 preset 就会整页保存 400。只挡控制字符和危险对象键。
 */
function isValidRoleId(id) {
  return (
    typeof id === 'string' &&
    id !== '' &&
    id.trim() === id &&
    !/[\u0000-\u001f\u007f]/.test(id) &&
    id !== '__proto__' &&
    id !== 'prototype' &&
    id !== 'constructor'
  );
}

function normalizeMatchList(raw) {
  const match = [];
  let total = 0;
  for (const value of splitMatch(raw)) {
    if (value.length > MAX_MATCH_ITEM_LENGTH) {
      console.warn(TAG, 'Ignoring oversized match pattern');
      continue;
    }
    total += value.length;
    if (total > MAX_MATCH_TOTAL_LENGTH) {
      console.warn(TAG, 'Ignoring patterns beyond the group length limit');
      break;
    }
    match.push(value);
  }
  return match;
}

// Reading historical YAML is tolerant. Writes must never silently turn invalid
// rules into a broader policy. Both paths produce the same ordered data model.
function parseConfig(raw, strict) {
  const errors = [];
  const input = isObject(raw) ? raw : {};
  const record = (value, path) => {
    if (isObject(value)) return value;
    if (strict) errors.push(path + ' 必须是对象');
    return {};
  };
  const choice = (value, choices, path) => {
    if (choices.includes(value)) return value;
    if (strict && value !== undefined) errors.push(path + ' 取值不合法');
    return choices[0];
  };
  const overrides = (raw, path) => {
    if (raw === undefined) return {};
    const pairs = Object.entries(record(raw, path));
    return Object.fromEntries(pairs.filter(([key, value]) => {
      if (key && key !== '__proto__' && (value === 'on' || value === 'off')) return true;
      if (strict) errors.push(path + '.' + key + ' 必须为 on 或 off，且键名必须有效');
      return false;
    }));
  };
  const discovery = input.discovery === undefined
    ? input.sources === undefined : choice(input.discovery, [false, true], 'discovery');
  const unlisted = choice(input.unlisted, ['open', 'closed'], 'unlisted');
  const sources = {};
  for (const [id, raw] of Object.entries(record(input.sources, 'sources'))) {
    if (strict && !SOURCE_ID_PATTERN.test(id)) errors.push('工具组 id 不合法：' + id);
    if (id === '__proto__') continue;
    const source = record(raw, 'sources.' + id);
    if (!isObject(raw)) continue;
    const match = strict ? splitMatch(source.match) : normalizeMatchList(source.match);
    if (strict) {
      if (!match.length) errors.push('工具组 ' + id + ' 的 match 不能为空');
      if (Array.isArray(source.match) && source.match.some(item => typeof item !== 'string')) errors.push(id + ' 的 match 只能包含字符串');
      if (matchTooLong(match)) errors.push('工具组 ' + id + ' 的 match 过长');
    }
    const label = typeof source.label === 'string' ? source.label : '';
    sources[id] = { label: (strict ? label.trim() : label) || id, match };
  }
  const roles = {};
  for (const [id, raw] of Object.entries(record(input.roles, 'roles'))) {
    if (strict && !isValidRoleId(id)) errors.push('角色 id 不合法：' + id);
    if (id === '__proto__') continue;
    const role = record(raw, 'roles.' + id);
    if (!isObject(raw)) continue;
    roles[id] = {
      mode: choice(role.mode, ['open', 'allow'], id + '.mode'),
      groups: overrides(role.groups, id + '.groups'),
      tools: overrides(role.tools, id + '.tools'),
    };
  }
  return { errors, config: { discovery, unlisted, sources, roles } };
}

function normalizeConfig(raw) {
  return parseConfig(raw, false).config;
}

function normalizeDraft(raw) {
  return parseConfig(raw, true);
}

function configVersion(config) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

// Probe exactly the row that a subsequent save would edit. A partial
// installation can expose ConfigEditor before the bundle is editable.
function configTarget(ctx) {
  const editor = optionalService(ctx, 'configEditor');
  if (typeof editor?.edit !== 'function') {
    return { reason: 'missing_editor', hint: '当前环境没有 configEditor 服务，无法从页面保存。' };
  }
  try {
    const entries = editor.entries?.() ?? [];
    const matches = entries.filter(({ options }) => options?.id === ROW_ID
      && (options.name === undefined || options.name === name));
    if (matches.length === 1) return { editor, entry: matches[0] };
  } catch {
    // The Loader may be reconciling entries during a reload.
  }
  return { reason: 'missing_entry', hint: `找不到本插件在 profile 中的配置行（id: ${ROW_ID}），请检查插件是否已启用并重新扫描。` };
}

async function saveDraft(ctx, draft) {
  const { errors, config } = normalizeDraft(draft);
  if (errors.length > 0) return { status: 400, body: { ok: false, error: errors.join('；') } };
  return writeConfig(ctx, config, draft.configVersion);
}

function resetConfig(ctx, expectedVersion) {
  return writeConfig(ctx, normalizeConfig({}), expectedVersion, { reset: true });
}

async function writeConfig(ctx, config, expectedVersion, { reset = false } = {}) {
  // Only legacy /save clients can omit the version.
  if ((reset || expectedVersion !== undefined) && (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion))) {
    return { status: 400, body: { ok: false, error: 'Invalid configVersion' } };
  }
  const { editor, entry, hint, reason } = configTarget(ctx);
  if (!entry) return { status: 200, body: { ok: false, error: hint, code: reason } };
  let savedVersion;
  await editor.edit(entry, (current) => {
    // Preserve unrepresentable legacy ids on ordinary saves only.
    const base = normalizeConfig(current);
    if (!reset) {
      for (const [id, role] of Object.entries(base.roles)) {
        if (!isValidRoleId(id)) config.roles[id] = role;
      }
    }
    savedVersion = configVersion(config);
    // The editor reads the current value under its write lock, including changes
    // from another window or a manual profile edit.
    if (expectedVersion !== undefined) {
      const currentVersion = configVersion(base);
      if (currentVersion !== expectedVersion && currentVersion !== savedVersion) {
        const error = httpError(409, 'The tool exposure configuration changed. Rescan before saving again.');
        error.code = 'config_conflict';
        throw error;
      }
    }
    return config;
  });
  return { status: 200, body: { ok: true, saved: true, appliedTo: 'new-sessions', configVersion: savedVersion } };
}

export { normalizeConfig, normalizeDraft, normalizeMatchList, isValidRoleId, configVersion, configTarget, saveDraft, resetConfig };
