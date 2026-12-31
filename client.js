/**
 * dsh-tool-exposure — Client half.
 *
 * 左侧菜单 →「工具暴露」：独立主页面，按角色管理继承工具与插件分组。
 *
 * 布局沿用 Host 的主题 token 与管理页设计语言：
 *   - 固定页头与操作反馈，独立滚动的角色/工具工作区；
 *   - 按页面实际可用宽度在双栏、横向角色列表和窄屏控件布局间切换；
 *   - 工具搜索与可见性筛选只改变展示，策略保持整组与单工具的原有语义。
 *
 * 与 Host 半的契约（必须与 index.js 保持一致）：
 *   GET  /plugins/dsh-tool-exposure/inventory
 *   POST /plugins/dsh-tool-exposure/save
 *   POST /plugins/dsh-tool-exposure/reset-config
 *   POST /plugins/dsh-tool-exposure/reset
 *   所有请求带 x-dsh-tool-exposure-plugin: 1 与 cache: 'no-store'。
 *
 * 解析规则与 Host resolveRolePolicy 完全一致：
 *   mode=open 基线全给 / allow 基线全不给 → groups 覆盖整组 → tools 覆盖单工具。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tool-exposure',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Locale namespace owned by this plugin. */
    const NS = 'dsh-tool-exposure';
    const PANEL_ID = 'dsh-tool-exposure';

    /** Same-origin Host routes (must stay in sync with ROUTE_PREFIX in index.js). */
    const ROUTE_INVENTORY = '/plugins/dsh-tool-exposure/inventory';
    const ROUTE_SAVE = '/plugins/dsh-tool-exposure/save';
    const ROUTE_RESET_CONFIG = '/plugins/dsh-tool-exposure/reset-config';
    const ROUTE_RESET = '/plugins/dsh-tool-exposure/reset';

    /** Guard header the Host requires; it rejects every request without it with 403. */
    const GUARD_HEADERS = { 'x-dsh-tool-exposure-plugin': '1' };

    // BEGIN generated policy.js
    // Pure policy rules. The DSH browser loader needs a single classic script.
    // npm run build embeds this module in client.js. Keep it free of imports.
    const SOURCE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
    const MAX_MATCH_ITEM_LENGTH = 256;
    const MAX_MATCH_TOTAL_LENGTH = 4096;
    /** Server names DSH accepts for MCP clients; reused for prompt-section names. */
    const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;

    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function splitMatch(raw) {
      const values = Array.isArray(raw) ? raw : [raw];
      return values.flatMap(value => typeof value === 'string' ? value.split(',') : [])
        .map(value => value.trim()).filter(Boolean);
    }

    function matchTooLong(items) {
      return items.some(item => item.length > MAX_MATCH_ITEM_LENGTH)
        || items.reduce((sum, item) => sum + item.length, 0) > MAX_MATCH_TOTAL_LENGTH;
    }

    /**
     * 通配符（* 与 ?）匹配器；其余字符按字面量处理。
     *
     * 不能用 `new RegExp('.*a.*a.*b')` 这类做法：失败匹配会指数级回溯（实测 8 个 `*a`
     * 就要 100+ 秒），而 match 来自配置，能经 /save 或手改 YAML 植入，会把单线程 Host
     * 卡死。这里用双指针 + 单星回溯，最坏 O(n*m)，不回溯爆炸。
     */
    function globToRegExp(pattern) {
      const source = String(pattern);
      return {
        test(name) {
          const text = String(name);
          let si = 0;
          let pi = 0;
          let star = -1;
          let mark = 0;
          while (si < text.length) {
            if (pi < source.length && (source[pi] === '?' || (source[pi] !== '*' && source[pi] === text[si]))) {
              si += 1;
              pi += 1;
            } else if (pi < source.length && source[pi] === '*') {
              star = pi;
              pi += 1;
              mark = si;
            } else if (star >= 0) {
              pi = star + 1;
              mark += 1;
              si = mark;
            } else {
              return false;
            }
          }
          while (pi < source.length && source[pi] === '*') pi += 1;
          return pi === source.length;
        },
      };
    }

    const CORE_GROUP = '@official/core';

    // Manual rules apply to the global entries available in this scope. Previews
    // also have the global name index, including on older registries that do not
    // distinguish preset-only tools. Live catalogs already carry their origin.
    function catalogForPolicy(config, catalog, globalNames) {
      if (config.discovery) return catalog;
      return catalog.filter(tool => !tool.presetOnly && !tool.agentLocal && (!globalNames || globalNames.has(tool.name)));
    }

    /** Stable automatic group identities are independent of tool names and registration order. */
    function providerGroup(provider) {
      if (provider === null || provider === undefined || typeof provider.plugin !== 'string' || provider.plugin === '') {
        return { id: '@unknown', label: 'Unknown provider', kind: 'unknown' };
      }
      if (typeof provider.mcpServer === 'string' && MCP_SERVER_NAME.test(provider.mcpServer)) {
        return { id: `@mcp/${provider.mcpServer}`, label: provider.mcpServer, kind: 'mcp' };
      }
      const official = provider.official === true;
      const extension = provider.extension === true
        || /^@deepseek-ai\/dsh-(?:experimental-|subagent-(?:codex|claude-code)$|timeline$|.+-bundle$)/.test(provider.plugin);
      if (official && !extension) return { id: CORE_GROUP, label: 'DSH core tools', kind: 'core' };
      return { id: `@plugin/${provider.plugin}`, label: provider.plugin, kind: official ? 'official' : 'plugin' };
    }

    /**
     * 官方基础工具合并，扩展按插件归组，全局和预设内的 MCP 按服务器归组。其他工具优先匹配自定义组。
     * 关闭 discovery 时只使用自定义 sources 的第一个匹配组。
     *
     * @param {string[]} servers 已配置但可能没有工具的 MCP 服务器名；
     *   自动发现模式下为它们建立零工具组，用来管理 instructions/资源提示词。
     */
    function buildToolIndex(config, names, catalog = [], servers = []) {
      names = names.filter(name => name !== 'run_code');
      const groups = [];
      for (const [id, source] of Object.entries(config.sources)) {
        const match = Array.isArray(source.match) ? source.match : splitMatch(source.match);
        groups.push({
          id,
          label: source.label,
          match,
          matchers: match.map(globToRegExp),
          tools: [],
        });
      }
      const owner = new Map();
      const ungrouped = [];
      const providers = new Map(catalog.map((tool) => [tool.name, tool.provider || null]));
      const automatic = new Map();
      const automaticGroup = (source) => {
        if (!automatic.has(source.id)) {
          automatic.set(source.id, { ...source, automatic: true, match: [], matchers: [], tools: [] });
        }
        return automatic.get(source.id);
      };
      const prioritized = (group) => group.kind === 'core' || group.kind === 'official' || group.kind === 'mcp';
      for (const name of names) {
        const provider = providers.get(name) || null;
        const detected = config.discovery ? providerGroup(provider) : null;
        let hit = detected && prioritized(detected) ? automaticGroup(detected) : null;
        for (const group of hit === null ? groups : []) {
          if (group.matchers.some((matcher) => matcher.test(name))) {
            hit = group;
            break;
          }
        }
        if (hit === null && detected) hit = automaticGroup(detected);
        if (hit === null) {
          ungrouped.push(name);
        } else {
          hit.tools.push(name);
          owner.set(name, hit.id);
        }
      }
      const rank = { core: 0, official: 1, mcp: 2, plugin: 3, unknown: 4 };
      // 没有工具的服务器也要成组：组的开关同时管理它在系统提示词里的
      // instructions section 与服务器名单中的出现。
      if (config.discovery) {
        for (const server of servers) {
          if (typeof server !== 'string' || !MCP_SERVER_NAME.test(server)) continue;
          const id = `@mcp/${server}`;
          if (automatic.has(id)) continue;
          automaticGroup({ id, label: server, kind: 'mcp' });
        }
      }
      const discovered = [...automatic.values()].sort((left, right) =>
        rank[left.kind] - rank[right.kind] || left.label.localeCompare(right.label));
      groups.unshift(...discovered.filter(prioritized));
      groups.push(...discovered.filter((group) => !prioritized(group)));
      const managed = [...owner.keys()];
      return { groups, owner, ungrouped, managed, providers };
    }

    /** 某角色的原始配置项；未配置返回 null。 */
    function roleEntryOf(config, roleId) {
      if (typeof roleId !== 'string' || roleId === '') return null;
      return Object.prototype.hasOwnProperty.call(config.roles, roleId) ? config.roles[roleId] : null;
    }

    function baselineToolVisible(mode, groupValue) {
      if (groupValue === 'on') return true;
      if (groupValue === 'off') return false;
      return mode !== 'allow';
    }

    // Older configurations and session snapshots used one switch for every
    // official plugin. Keep it as the default, including for newly loaded ones.
    function inheritedGroupValue(groupId, groups) {
      return groupId === CORE_GROUP || groupId?.startsWith('@plugin/@deepseek-ai/') ? groups?.['@official'] : undefined;
    }

    function groupVisible(mode, groupId, groups, provider) {
      // The first split preview stored per-module settings for built-ins.
      const moduleRule = groupId === CORE_GROUP && provider ? groups?.[`@plugin/${provider.plugin}`] : undefined;
      return baselineToolVisible(mode, moduleRule ?? groups?.[groupId] ?? inheritedGroupValue(groupId, groups));
    }

    function isToolVisible(mode, groupId, overrides, name, provider) {
      const value = overrides?.tools?.[name];
      if (value === 'on' || value === 'off') return value === 'on';
      return groupVisible(mode, groupId, overrides?.groups, provider);
    }

    function resolveRolePolicy(config, roleId, index) {
      const entry = roleEntryOf(config, roleId);
      const mode = entry?.mode ?? (config.unlisted === 'closed' ? 'allow' : 'open');
      const groupOverrides = entry?.groups ?? {};
      const visible = new Set();
      const hidden = new Set();
      for (const [name, id] of index.owner) {
        (isToolVisible(mode, id, entry, name, index.providers.get(name)) ? visible : hidden).add(name);
      }
      // An individual tool exception never re-enables a disabled server's prompt.
      const serverPrompts = new Map();
      const serverTools = new Map();
      for (const group of index.groups) {
        if (group.kind !== 'mcp') continue;
        const server = group.id.slice(5);
        const enabled = baselineToolVisible(mode, groupOverrides[group.id]);
        const allowed = group.tools.filter(name => visible.has(name));
        if (group.tools.length) serverTools.set(server, allowed);
        serverPrompts.set(server, enabled && (!group.tools.length || allowed.length > 0));
      }
      // A server can start providing instructions or resources without changing the tool registry.
      if (config.discovery) {
        for (const [id, value] of Object.entries(groupOverrides)) {
          if (!id.startsWith('@mcp/')) continue;
          const server = id.slice(5);
          if (MCP_SERVER_NAME.test(server) && !serverPrompts.has(server)) serverPrompts.set(server, value === 'on');
        }
      }
      return { mode, configured: entry !== null, visible, hidden, serverPrompts, serverTools };
    }

    /** 策略视图里单个服务器的提示词可见性（未成组的服务器按 mode 回退）。 */
    function serverVisibleInView(view, server) {
      if (typeof server !== 'string') return false;
      return view.serverPrompts.get(server) ?? (view.mode !== 'allow');
    }
    // END generated policy.js

    /** After a save the Host row reloads; wait, then rescan with bounded retries. */
    const SAVE_RESCAN_DELAY_MS = 800;
    const RESCAN_RETRY_MS = 600;
    const RESCAN_RETRIES = 3;
    const CATALOG_CHANGE_DELAY_MS = 250;

    /** Successful notices fade out on their own. */
    const NOTICE_TTL_MS = 4000;

    const DICT = {
      en: {
        nav: 'Tool exposure',
        title: 'Tool exposure',
        intro:
          'Manage tool visibility by role. Saved changes apply to new sessions.',
        back: 'Back to conversation',
        roleSearch: 'Find a role',
        roleNoMatch: 'No matching roles.',
        toolSearch: 'Search tools, plugins or descriptions',
        filterLabel: 'Tool visibility',
        filterAll: 'All tools',
        filterVisible: 'Visible',
        filterHidden: 'Hidden',
        clearFilters: 'Clear filters',
        noMatches: 'No tools match these filters.',
        matchCount: '{count} matching tools',
        matchCountOne: '{count} matching tool',
        toolCount: '{count} tools',
        toolCountOne: '{count} tool',
        filterHint: 'Group switches affect the whole group.',
        expandAll: 'Expand all',
        collapseAll: 'Collapse all',
        statVisible: 'Visible tools',
        statVisibleOne: 'Visible tool',
        statHidden: 'Hidden tools',
        statHiddenOne: 'Hidden tool',
        statGroups: 'Tool groups',
        statGroupsOne: 'Tool group',
        advanced: 'Advanced settings',
        draftKept: 'Your draft is kept when you return to the conversation.',
        loading: 'Loading…',
        loadFailedTitle: 'Could not load the exposure matrix',
        loadFailedHint: 'Make sure the Host half of this bundle is enabled, then retry. Reloading the page also works.',
        retry: 'Retry',
        rolesTitle: 'Roles',
        rolesIntro: 'Pick a role to edit which managed tool groups it can see.',
        roleMeta: '{mode} · {visible}/{managed} visible',
        roleUnconfigured: 'not configured',
        roleDefault: 'default',
        roleHidden: 'Not listed',
        roleHiddenHint: 'This preset is hidden in the new session picker. You can still edit its tool rules.',
        roleBroken: 'activation failed',
        roleReset: 'Use global default',
        roleResetHint: 'Remove this role entry and inherit the global default again.',
        roleEmpty: 'No agent preset was found, so there is no role to configure.',
        roleNoDescription: 'No description.',
        presetStandardName: 'Standard mode',
        presetStandardDescription: 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.',
        presetChatName: 'Chat mode',
        presetChatDescription: 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.',
        presetPtcName: 'PTC mode',
        presetPtcDescription: 'All Standard mode capabilities, with programmatic tool calling for batch processing and result analysis.',
        presetAgentName: 'Agent Mode',
        presetAgentDescription: 'Work with code, documents and data using tools through run_code.',
        presetLegacyName: 'Legacy mode',
        presetLegacyDescription: 'Call individual tools directly to work with files, commands and web search.',
        presetMinimalName: 'Minimal mode',
        presetMinimalDescription: 'Use terminal commands and image reading with context compaction to test basic capabilities.',
        presetCordisName: 'Creator mode',
        presetCordisDescription: 'Customize DSH through plugins, interface changes, tools, and agent presets.',
        presetRestrictedHint: 'This preset limits its own allowed tools at the root registry. Only tools admitted by the preset are shown below.',
        baselineTitle: 'Default rule',
        baselineDescOpen: 'Tools are visible by default. Turn off individual tools or groups as needed.',
        baselineDescAllow: 'Tools are hidden by default. Only selected tools and groups are visible.',
        modeOpen: 'Open by default',
        modeAllow: 'Allow-list',
        groupsTitle: 'Tool groups',
        globalTools: 'Global tools',
        coreTools: 'DSH core tools',
        coreHint: 'Built-in and preset tools',
        extensions: 'Official extensions',
        thirdParty: 'Third-party plugins',
        servers: 'MCP servers',
        customSection: 'Custom groups',
        legacyOfficial: 'Your previous rule keeps official plugins {state} by default. Each plugin can be changed independently.',
        followMode: 'Use role default',
        unknownProvider: 'Unknown provider',
        providerLabel: 'Provided by {plugin}',
        mcpServer: 'MCP server',
        promptShown: 'Prompt allowed',
        promptHidden: 'Prompt hidden',
        deferredTool: 'On demand · requires {loader}. Counts above include registered tools only.',
        mcpPromptOnly: 'no tools · this switch also controls the server’s prompt text',
        automaticGroup: 'Detected from registrations',
        noGlobalTools: 'This role has no manageable tools.',
        groupTools: '{count} tools',
        groupToolsOne: '{count} tool',
        groupPartial: 'partly visible',
        expand: 'Expand',
        collapse: 'Collapse',
        toolVisible: 'visible',
        toolHidden: 'hidden',
        ungroupedTitle: 'Ungrouped tools',
        ungroupedHint: 'These global tools match no tool group, so this policy never touches them.',
        ungroupedEmpty: 'No ungrouped tool.',
        globalTitle: 'Global',
        discoveryTitle: 'Group by providing plugin',
        discoveryHint: 'Group DSH core tools together, extensions by plugin and MCP tools by server. When off, custom groups manage only global tools available to this role.',
        unlistedLabel: 'Roles without their own entry',
        unlistedOpen: 'Unrestricted',
        unlistedClosed: 'No managed tools',
        unlistedHint: 'Applies to roles that have no entry of their own.',
        manageTitle: 'Manage tool groups',
        manageHint: 'Custom groups match tool names with * and ?. They take priority over third-party groups. Official plugins keep separate groups. New groups precede a * fallback.',
        manageAdd: 'Add tool group',
        manageEmpty: 'No custom tool groups.',
        manageLabel: 'Label',
        manageMatch: 'Match',
        manageMatchHint: 'Tool name or wildcard (*)',
        manageId: 'id',
        manageRemove: 'Delete',
        manageAddTitle: 'New tool group',
        manageAddConfirm: 'Add',
        manageCancel: 'Cancel',
        manageInvalidId: 'Invalid group id: {id}',
        manageDuplicateId: 'That group id already exists.',
        manageEmptyMatch: 'Match for group "{label}" cannot be empty.',
        manageIdHint: 'The id may contain lowercase letters, digits and hyphens only.',
        manageMatchTooLong: 'A match item is too long (max 256 characters each, 4096 total).',
        manageRemoveLabel: 'Delete tool group {label}',
        manageRename: 'Rename',
        manageRenameConfirm: 'Rename',
        manageRenameCancel: 'Cancel',
        save: 'Save',
        saving: 'Saving…',
        discard: 'Discard',
        discarded: 'Draft discarded.',
        rescan: 'Rescan',
        rescanning: 'Scanning…',
        resetConfig: 'Reset settings',
        resetConfigConfirm: 'Reset Tool Exposure to its defaults?\n\nThis immediately deletes all custom groups, all role rules (including missing presets), and unsaved edits. New sessions will use automatic grouping and show all tools allowed by DSH. Existing sessions keep their rules.',
        resettingConfig: 'Resetting settings…',
        resetConfigDone: 'Settings reset. New sessions will use the defaults.',
        resetConfigFailed: 'Could not reset settings: {error}',
        lift: 'Remove tool restrictions from current sessions',
        lifting: 'Lifting…',
        liftConfirm: 'Lift every restriction this plugin applied to live sessions?',
        liftYes: 'Confirm',
        liftNo: 'Cancel',
        liftDone: 'Lifted the policy on {count} live session(s).',
        liftDesc: 'Remove this plugin’s restrictions from all loaded sessions and subagents. Saved settings continue to apply to new sessions.',
        saved: 'Saved; new sessions pick it up.',
        unsaved: 'Unsaved changes',
        saveFailed: 'Save failed: {error}',
        saveFailedShort: 'Save failed',
        saveConflict: 'The configuration changed elsewhere. Your draft is still here. Rescan to load the latest settings.',
        rescanFailed: 'Rescan failed: {error}',
        rescanDone: 'Tool list updated.',
        rescanWaiting: 'Your changes were saved. Waiting for DSH to load them.',
        dismissNotice: 'Dismiss message',
        rescanKept: 'Tool list updated. Your draft is intact.',
        rescanDiscard: 'Settings changed elsewhere. Discard your draft and load the new settings?',
        interactiveRequired: 'Open Tool Exposure in DSH Desktop or sign in to DSH Web to edit settings.',
        missingEntry: 'DSH cannot find the tool-exposure configuration. Check that the plugin is enabled, then rescan.',
        inactiveTitle: 'Unmatched rules ({count})',
        inactiveHint: 'These rules apply again when the group or tool returns. Remove a rule from the draft only if you no longer need it, then save.',
        inactiveRemove: 'Remove rule',
        inactiveAll: 'Remove all unmatched rules from draft',
        inactiveTool: 'Tool',
        removeGroupConfirm: 'Remove tool group "{label}" from the draft?',
        diagnosticsTitle: 'Warnings',
        effectiveTitle: 'Effective tools',
        effectiveVisible: 'Visible {count}',
        effectiveHidden: 'Hidden {count}',
        effectiveNone: 'none',
        readonlyHint: 'Saving from this page is unavailable; edit the profile cordis.patch.yml instead.',
        editHint: 'Click a role card to edit it.',
      },
      zh: {
        nav: '工具暴露',
        title: '工具暴露',
        intro:
          '按角色管理工具可见性，保存后对新建会话生效。',
        back: '返回会话',
        roleSearch: '查找角色',
        roleNoMatch: '没有匹配的角色。',
        toolSearch: '搜索工具、插件或描述',
        filterLabel: '工具可见性',
        filterAll: '全部工具',
        filterVisible: '仅可见',
        filterHidden: '仅隐藏',
        clearFilters: '清除筛选',
        noMatches: '没有符合筛选条件的工具。',
        matchCount: '匹配 {count} 个工具',
        matchCountOne: '匹配 {count} 个工具',
        toolCount: '共 {count} 个工具',
        toolCountOne: '共 {count} 个工具',
        filterHint: '整组开关作用于全组',
        expandAll: '全部展开',
        collapseAll: '全部收起',
        statVisible: '可见工具',
        statVisibleOne: '可见工具',
        statHidden: '隐藏工具',
        statHiddenOne: '隐藏工具',
        statGroups: '工具分组',
        statGroupsOne: '工具分组',
        advanced: '高级设置',
        draftKept: '返回会话后草稿仍会保留。',
        loading: '加载中…',
        loadFailedTitle: '矩阵数据加载失败',
        loadFailedHint: '请确认本 bundle 的 Host 半已启用后重试，刷新页面也可以。',
        retry: '重试',
        rolesTitle: '角色',
        rolesIntro: '选择一个角色，编辑它能看到的受管工具组。',
        roleMeta: '{mode} · 可见 {visible}/{managed}',
        roleUnconfigured: '未配置',
        roleDefault: '默认',
        roleHidden: '未列出',
        roleHiddenHint: '新建会话时的选择器隐藏了此预设，仍可编辑它的工具规则。',
        roleBroken: '激活失败',
        roleReset: '恢复全局默认',
        roleResetHint: '删除本角色条目，重新继承全局默认。',
        roleEmpty: '没有找到任何 agent preset，暂无可配置的角色。',
        roleNoDescription: '暂无说明。',
        presetStandardName: '标准模式',
        presetStandardDescription: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
        presetChatName: '聊天模式',
        presetChatDescription: '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。',
        presetPtcName: 'PTC 模式',
        presetPtcDescription: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
        presetAgentName: '智能体模式',
        presetAgentDescription: '通过 run_code 调用工具，处理代码、文档和数据。',
        presetLegacyName: '传统模式',
        presetLegacyDescription: '直接调用各项工具，处理文件、执行命令和搜索网页。',
        presetMinimalName: '极简模式',
        presetMinimalDescription: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
        presetCordisName: '创造模式',
        presetCordisDescription: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
        presetRestrictedHint: '此预设在根注册表层限制了允许使用的工具，下方仅列出该预设允许的工具。',
        baselineTitle: '默认规则',
        baselineDescOpen: '工具默认可见，可单独关闭工具或分组。',
        baselineDescAllow: '工具默认隐藏，只开放你选择的工具或分组。',
        modeOpen: '默认开放',
        modeAllow: '白名单',
        groupsTitle: '工具组',
        globalTools: '全局工具',
        coreTools: 'DSH 基础工具',
        coreHint: '内置工具与预设工具',
        extensions: '官方扩展',
        thirdParty: '第三方插件',
        servers: 'MCP 服务器',
        customSection: '自定义分组',
        legacyOfficial: '沿用旧版设置，官方插件默认{state}。下方可逐个调整。',
        followMode: '跟随角色默认规则',
        unknownProvider: '来源未知',
        providerLabel: '提供插件：{plugin}',
        mcpServer: 'MCP 服务器',
        promptShown: '允许显示提示词',
        promptHidden: '提示词已隐藏',
        deferredTool: '按需加载 · 需要先启用 {loader}。上方概览只统计已注册工具。',
        mcpPromptOnly: '无工具 · 开关同时控制该服务器的提示词',
        automaticGroup: '根据注册来源自动识别',
        noGlobalTools: '此角色暂无可管理的工具。',
        groupTools: '{count} 个工具',
        groupToolsOne: '{count} 个工具',
        groupPartial: '部分可见',
        expand: '展开',
        collapse: '收起',
        toolVisible: '可见',
        toolHidden: '隐藏',
        ungroupedTitle: '未归组工具',
        ungroupedHint: '这些全局工具没有被任何工具组匹配，不受本策略影响。',
        ungroupedEmpty: '没有未归组的工具。',
        globalTitle: '全局',
        discoveryTitle: '按提供插件自动分组',
        discoveryHint: '合并 DSH 基础工具，按插件区分扩展，按服务器区分 MCP 工具。关闭后，自定义组仅管理当前角色可用的全局工具。',
        unlistedLabel: '没有单独配置的角色',
        unlistedOpen: '不限制',
        unlistedClosed: '看不到受管工具',
        unlistedHint: '没有单独条目的角色继承此设置。',
        manageTitle: '管理工具组',
        manageHint: '自定义组用 * 与 ? 匹配工具名，优先于第三方自动分组。每个官方插件保留独立分组。新增分组排在 * 兜底组之前。',
        manageAdd: '添加工具组',
        manageEmpty: '还没有自定义工具组。',
        manageLabel: '名称',
        manageMatch: '匹配',
        manageMatchHint: '工具名或通配符（*）',
        manageId: 'id',
        manageRemove: '删除',
        manageAddTitle: '新建工具组',
        manageAddConfirm: '添加',
        manageCancel: '取消',
        manageInvalidId: '工具组 id 不合法：{id}',
        manageDuplicateId: '该工具组 id 已存在。',
        manageEmptyMatch: '工具组「{label}」的匹配不能为空。',
        manageIdHint: 'id 只能用小写字母、数字和连字符。',
        manageMatchTooLong: '匹配项过长（单项最多 256 个字符，总计最多 4096 个）。',
        manageRemoveLabel: '删除工具组 {label}',
        manageRename: '改名',
        manageRenameConfirm: '确定',
        manageRenameCancel: '取消',
        save: '保存',
        saving: '保存中…',
        discard: '放弃修改',
        discarded: '已放弃未保存的修改。',
        rescan: '重新扫描',
        rescanning: '扫描中…',
        resetConfig: '重置配置',
        resetConfigConfirm: '确定将「工具暴露」恢复为默认配置吗？\n\n确认后立即清空所有自定义工具组、全部角色规则（含已移除的角色）和未保存的修改。新建会话将自动分组，默认显示 DSH 允许的所有工具。已有会话保持原规则。',
        resettingConfig: '正在重置配置…',
        resetConfigDone: '配置已重置，新建会话使用默认设置。',
        resetConfigFailed: '重置配置失败：{error}',
        lift: '解除所有当前会话的工具限制',
        lifting: '解除中…',
        liftConfirm: '确定解除本插件在所有现有会话上注册的工具限制吗？',
        liftYes: '确认解除',
        liftNo: '取消',
        liftDone: '已解除 {count} 个现有会话上的策略。',
        liftDesc: '撤销本插件对所有已加载会话和子代理的工具限制；已保存设置继续用于新建会话。',
        saved: '已保存，新建会话生效。',
        unsaved: '有未保存的修改',
        saveFailed: '保存失败：{error}',
        saveFailedShort: '保存失败',
        saveConflict: '配置已在别处更新。当前草稿已保留，重新扫描可读取最新配置。',
        rescanFailed: '重新扫描失败：{error}',
        rescanDone: '工具清单已更新。',
        rescanWaiting: '修改已保存，正在等 DSH 载入。',
        dismissNotice: '关闭提示',
        rescanKept: '工具清单已更新，未保存的修改已保留。',
        rescanDiscard: '配置已在别处更新。要放弃当前草稿并载入最新配置吗？',
        interactiveRequired: '请从 DSH 桌面端打开「工具暴露」，或登录 DSH 网页端后再修改设置。',
        missingEntry: 'DSH 未找到可编辑的 tool-exposure 配置行。请确认插件已启用，再重新扫描。',
        inactiveTitle: '暂未匹配的规则（{count}）',
        inactiveHint: '工具组或工具恢复后，这些规则会再次生效。确认不再需要时，可从草稿中移除并保存。',
        inactiveRemove: '移除规则',
        inactiveAll: '从草稿移除全部未匹配规则',
        inactiveTool: '工具',
        removeGroupConfirm: '从草稿中删除工具组「{label}」？',
        diagnosticsTitle: '提示',
        effectiveTitle: '最终可见工具',
        effectiveVisible: '可见 {count}',
        effectiveHidden: '隐藏 {count}',
        effectiveNone: '无',
        readonlyHint: '当前环境无法从页面保存；请直接编辑本 profile 的 cordis.patch.yml。',
        editHint: '点选一个角色卡片开始编辑。',
      },
    };

    /* ------------------------------------------------------------------ */
    /* 翻译                                                                */
    /* ------------------------------------------------------------------ */

    function detectLocale() {
      try {
        const lang = (document.documentElement.lang || navigator.language || 'en').toLowerCase();
        return lang.startsWith('zh') ? 'zh' : 'en';
      } catch {
        return 'en';
      }
    }

    function fallbackTranslate(key) {
      const dict = DICT[detectLocale()] || DICT.en;
      const value = dict[key];
      if (typeof value === 'string') return value;
      return typeof DICT.en[key] === 'string' ? DICT.en[key] : key;
    }

    function makeTranslate(bound) {
      if (typeof bound !== 'function') return fallbackTranslate;
      return (key) => {
        let value;
        try {
          value = bound(key);
        } catch {
          return fallbackTranslate(key);
        }
        return typeof value === 'string' && value !== '' && value !== key ? value : fallbackTranslate(key);
      };
    }

    let translateFn = fallbackTranslate;
    let presetTranslateFn = null;
    let resolvePackageText = null;

    // Same display contract as dsh-agent-preset-registry/display; no private Client imports.
    const BUILT_IN_PRESET_COPY = new Map([
      ['standard', 'presetStandard'], ['chat', 'presetChat'], ['ptc', 'presetPtc'],
      ['minimal', 'presetMinimal'], ['cordis', 'presetCordis'],
    ]);

    function presetText(key) {
      try {
        const value = presetTranslateFn?.(key);
        if (typeof value === 'string' && value !== '' && value !== key) return value;
      } catch { /* A custom profile may omit the official preset UI dictionaries. */ }
    }

    function roleDisplayText(role, agentMode) {
      // 0.4.1 keeps ptc and standard as policy ids. A declared cordis is
      // now user-defined, and standard still uses the Host's original keys.
      let prefix = role.name === undefined ? BUILT_IN_PRESET_COPY.get(role.id) : undefined;
      if (agentMode && prefix === 'presetPtc') prefix = 'presetAgent';
      if (agentMode && prefix === 'presetCordis') prefix = undefined;
      const fallback = agentMode && prefix === 'presetStandard' ? 'presetLegacy' : prefix;
      return {
        displayName: prefix === undefined ? asText(role.name) || role.id : presetText(prefix + 'Name') ?? t(fallback + 'Name'),
        displayDescription: prefix === undefined ? asText(role.description) : presetText(prefix + 'Description') ?? t(fallback + 'Description'),
      };
    }

    function t(key) {
      return translateFn(key);
    }

    function countText(key, count) {
      return fill(t(count === 1 ? key + 'One' : key), { count: String(count) });
    }

    function fill(template, values) {
      let text = typeof template === 'string' ? template : '';
      const source = values !== null && typeof values === 'object' ? values : {};
      for (const key of Object.keys(source)) text = text.split(`{${key}}`).join(String(source[key]));
      return text;
    }

    /* ------------------------------------------------------------------ */
    /* 小工具                                                              */
    /* ------------------------------------------------------------------ */

    function asText(value) {
      return typeof value === 'string' ? value.trim() : '';
    }

    function packageDisplayText(value) {
      if (!isObject(value)) return asText(value);
      try {
        const translated = asText(resolvePackageText?.(value));
        if (translated) return translated;
      } catch { /* Older hosts may have no package text resolver. */ }
      return asText(value[detectLocale()]) || asText(value.en);
    }

    function groupLabel(id, label) {
      const value = asText(label);
      if (id === CORE_GROUP) return t('coreTools');
      if (id === '@unknown') return t('unknownProvider');
      return id === 'global' && value === 'Global tools' ? t('globalTools') : value === '' ? id : value;
    }

    function errorTextOf(error) {
      return error instanceof Error && error.message !== '' ? error.message : String(error);
    }

    function saveFailureNotice(error, reset) {
      const text = error?.code === 'config_conflict'
        ? t('saveConflict')
        : fill(reset ? t('resetConfigFailed') : t('saveFailed'), { error: errorTextOf(error) });
      return { tone: 'error', text };
    }

    function slugify(text) {
      return asText(text)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32)
        .replace(/-+$/g, '');
    }

    /** 生成一个未被占用的默认组 id（中文名称 slug 为空时用）。 */
    function nextGroupId(sources) {
      let index = 1;
      while (Object.prototype.hasOwnProperty.call(sources, `group-${index}`)) index += 1;
      return `group-${index}`;
    }

    /**
     * Deterministic snapshot for dirty comparison.
     * Object key order is preserved on purpose: sources order decides first-match
     * group ownership, so a pure reorder must count as a change.
     */
    function stableSnapshot(value) {
      return JSON.stringify(value);
    }

    function wait(ms) {
      return new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
    }

    function copyOverrides(value) {
      const out = {};
      if (!isObject(value)) return out;
      for (const key of Object.keys(value)) {
        if (value[key] === 'on' || value[key] === 'off') out[key] = value[key];
      }
      return out;
    }

    /* ------------------------------------------------------------------ */
    /* HTTP                                                                */
    /* ------------------------------------------------------------------ */

    async function requestJson(url, options) {
      const hasBody = options !== undefined && options.body !== undefined;
      const init = {
        cache: 'no-store',
        method: options !== undefined && options.method !== undefined ? options.method : 'GET',
        headers: hasBody
          ? { ...GUARD_HEADERS, accept: 'application/json', 'content-type': 'application/json' }
          : { ...GUARD_HEADERS, accept: 'application/json' },
      };
      if (url === ROUTE_INVENTORY) init.headers['x-dsh-tool-exposure-catalog'] = 'refs-v1';
      if (hasBody) init.body = options.body;
      const response = await fetch(url, init);
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const detail = response.status === 401 || payload?.code === 'interactive_required'
          ? t('interactiveRequired')
          : isObject(payload) && typeof payload.error === 'string' && payload.error !== ''
            ? payload.error
            : `HTTP ${response.status}`;
        const error = new Error(detail);
        if (typeof payload?.code === 'string') error.code = payload.code;
        throw error;
      }
      if (!isObject(payload)) throw new Error(`HTTP ${response.status}`);
      if (payload.ok === false) {
        throw new Error(
          typeof payload.error === 'string' && payload.error !== '' ? payload.error : `HTTP ${response.status}`,
        );
      }
      if (payload.catalogFormat === 'refs-v1') {
        const global = payload.globalTools;
        for (const [id, items] of Object.entries(payload.roleTools)) {
          payload.roleTools[id] = items.map(item => {
            if (isObject(item)) return item;
            if (!Number.isInteger(item) || !global[item]) throw new Error(t('loadFailedTitle'));
            return global[item];
          });
        }
        payload.tools = global;
      }
      return payload;
    }

    /* ------------------------------------------------------------------ */
    /* 草稿模型（与 Host normalizeConfig / normalizeDraft 对齐）            */
    /* ------------------------------------------------------------------ */

    // Cleanup looks for registrations across the installation. The visible
    // catalog of a single preset can be narrower, and a custom group can
    // temporarily take ownership of every tool from an installed provider.
    function knownRegistrations(inventory) {
      const groups = new Set(['@official', CORE_GROUP, '@unknown', ...(inventory.installedPluginGroups ?? [])]);
      const tools = new Set();
      const prefixes = new Set();
      const addServer = (name) => {
        if (typeof name !== 'string' || !MCP_SERVER_NAME.test(name)) return;
        groups.add('@mcp/' + name);
        prefixes.add('mcp__' + name + '__');
      };
      for (const server of inventory.mcpServers ?? []) addServer(server?.name);
      for (const name of inventory.disabledMcpServers ?? []) addServer(name);
      for (const role of inventory.roles ?? []) {
        for (const name of role.scopedServers ?? []) addServer(name);
      }
      const catalogs = new Set([inventory.globalTools ?? inventory.tools, ...Object.values(inventory.roleTools ?? {})]);
      for (const rows of catalogs) {
        if (!Array.isArray(rows)) continue;
        for (const tool of rows) {
          if (!tool?.name || tool.name === 'run_code') continue;
          tools.add(tool.name);
          for (const name of tool.deferredTools ?? []) tools.add(name);
          const group = providerGroup(tool.provider);
          groups.add(group.id);
          if (group.id === CORE_GROUP) groups.add('@plugin/' + tool.provider.plugin);
          if (group.kind === 'mcp') addServer(tool.provider.mcpServer);
        }
      }
      // A disconnected server and an on-demand loader may list no tools.
      // Server names can themselves contain "__", so use the full prefix.
      const servers = [...prefixes];
      return { groups, hasTool: name => tools.has(name)
        || (name.startsWith('mcp__') && servers.some(prefix => name.startsWith(prefix))) };
    }

    // This optional stream only invalidates the preview. Read the actual
    // catalog via the guarded inventory route, never from a status frame.
    function watchServers(ctx, refresh) {
      if (typeof ctx.inject !== 'function') return;
      let previous;
      let scope;
      try {
        // Cordis enforces dotted-service injection on `remote.mcpManager`.
        scope = ctx.inject(['remote', 'remote.mcpManager', 'remoteAccess'], (owner) => {
          try {
            const access = owner.remoteAccess;
            const remote = owner.remote;
            const mcp = remote?.mcpManager;
            if (!access?.whenAccess || !remote?.$stream || !mcp?.watch) return;
            return access.whenAccess('mcpManager/watch', () => {
              let stream;
              try {
                stream = remote.$stream({
                  name: 'Tool exposure MCP status',
                  open: signal => mcp.watch(signal),
                  ended: () => new Error('MCP status stream ended'),
                });
              } catch {
                return [];
              }
              const follow = async () => {
                for await (const item of stream) {
                  if (stream.signal.aborted) return;
                  const rows = Array.isArray(item.value) ? item.value : [];
                  const current = JSON.stringify(rows.map(server => [
                    server?.name,
                    server?.configured,
                    server?.status?.state,
                    server?.status?.toolCount,
                    server?.status?.connectedAt,
                  ]));
                  item.accept();
                  if (previous !== undefined && current !== previous) refresh();
                  previous = current;
                }
              };
              // An unsupported stream must not disable focus or manual refresh.
              void follow().catch(() => {});
              return () => { void stream.dispose().catch(() => {}); };
            });
          } catch {
            // Focus and manual scans remain available if stream setup fails.
          }
        });
      } catch {
        // Not all DSH versions expose the remote access service.
        return;
      }
      return () => { void Promise.resolve(scope?.dispose?.()).catch(() => {}); };
    }

    function draftFromInventory(payload) {
      const sources = {};
      for (const source of Array.isArray(payload.sources) ? payload.sources : []) {
        if (!isObject(source) || typeof source.id !== 'string' || source.id === '') continue;
        const label = asText(source.label);
        sources[source.id] = {
          label: label === '' ? source.id : label,
          match: Array.isArray(source.match) ? source.match.join(', ') : '',
        };
      }
      const roles = Object.create(null);
      for (const role of Array.isArray(payload.roles) ? payload.roles : []) {
        if (!isObject(role) || typeof role.id !== 'string' || role.id === '') continue;
        roles[role.id] = {
          configured: role.configured === true,
          mode: role.mode === 'allow' ? 'allow' : 'open',
          groups: copyOverrides(role.groups),
          tools: copyOverrides(role.tools),
        };
      }
      // 配置里存在、但当前 preset 名册里已经没有的角色：原样保留，保存时回传。
      // 页面不渲染它们（没有对应角色卡片），但绝不能因为一次保存就静默删掉。
      if (isObject(payload.orphanRoles)) {
        for (const roleId of Object.keys(payload.orphanRoles)) {
          if (typeof roleId !== 'string' || roleId === '' || Object.hasOwn(roles, roleId)) continue;
          const role = payload.orphanRoles[roleId];
          if (!isObject(role)) continue;
          roles[roleId] = {
            configured: true,
            mode: role.mode === 'allow' ? 'allow' : 'open',
            groups: copyOverrides(role.groups),
            tools: copyOverrides(role.tools),
          };
        }
      }
      return { discovery: payload.discovery === true, unlisted: payload.unlisted === 'closed' ? 'closed' : 'open', sources, roles };
    }

    function ensureRoleEntry(draft, roleId) {
      const stored = roleEntryOf(draft, roleId);
      const base = isObject(stored) ? stored : null;
      const configured = base !== null && base.configured === true;
      const mode = configured ? (base.mode === 'allow' ? 'allow' : 'open') : draft.unlisted === 'closed' ? 'allow' : 'open';
      return {
        configured: true,
        mode,
        groups: base !== null ? copyOverrides(base.groups) : {},
        tools: base !== null ? copyOverrides(base.tools) : {},
      };
    }

    function serializeDraft(draft) {
      const sources = {};
      for (const id of Object.keys(draft.sources)) {
        const source = draft.sources[id];
        const label = asText(source.label);
        sources[id] = { label: label === '' ? id : label, match: splitMatch(source.match) };
      }
      const roles = {};
      for (const roleId of Object.keys(draft.roles).sort()) {
        const role = draft.roles[roleId];
        if (!isObject(role) || role.configured !== true) continue;
        roles[roleId] = {
          mode: role.mode === 'allow' ? 'allow' : 'open',
          groups: copyOverrides(role.groups),
          tools: copyOverrides(role.tools),
        };
      }
      return { discovery: draft.discovery === true, unlisted: draft.unlisted === 'closed' ? 'closed' : 'open', sources, roles };
    }

    function matchesSavedConfig(payload, confirmation, nextDraft) {
      if (confirmation.version !== null && typeof payload.configVersion === 'string') {
        return payload.configVersion === confirmation.version;
      }
      return stableSnapshot(serializeDraft(nextDraft ?? draftFromInventory(payload))) === confirmation.snapshot;
    }

    function draftProblemOf(draft) {
      if (draft === null) return '';
      for (const id of Object.keys(draft.sources)) {
        const source = draft.sources[id];
        if (!SOURCE_ID_PATTERN.test(id)) return fill(t('manageInvalidId'), { id });
        const items = splitMatch(source.match);
        if (items.length === 0) {
          const label = asText(source.label);
          return fill(t('manageEmptyMatch'), { label: label === '' ? id : label });
        }
        if (matchTooLong(items)) {
          return t('manageMatchTooLong');
        }
      }
      return '';
    }

    /* ------------------------------------------------------------------ */
    /* 基础控件（对照 DSH 0.2.2-rc.3 的 ui-primitives 源码）                */
    /* ------------------------------------------------------------------ */

    /** Host Switch：36×20 轨道、16×16 圆形滑块。 */
    function Switch(props) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          className: 'tx-switch',
          'aria-checked': props.checked === true,
          'aria-label': props.mixed === true ? `${props.label} · ${t('groupPartial')}` : props.label,
          title: props.label,
          'data-mixed': props.mixed === true ? 'true' : undefined,
          disabled: props.disabled === true,
          onClick: (event) => {
            event.stopPropagation();
            if (props.disabled === true) return;
            props.onChange(!(props.checked === true));
          },
        },
        h('span', { className: 'tx-switchThumb', 'aria-hidden': 'true' }),
      );
    }

    /** Host SegmentedTabs 的 sm 尺寸；此处用于值选择，保留按钮组语义。 */
    function Segmented(props) {
      return h(
        'div',
        { className: 'tx-seg', role: 'group', 'aria-label': props.ariaLabel,
          style: { gridTemplateColumns: `repeat(${props.options.length}, minmax(0, 1fr))` } },
        h('span', {
          className: 'tx-segIndicator', 'aria-hidden': 'true',
          style: {
            width: `calc((100% - 4px) / ${props.options.length})`,
            transform: `translateX(${Math.max(0, props.options.findIndex((option) => option.value === props.value)) * 100}%)`,
          },
        }),
        props.options.map((option) =>
          h(
            'button',
            {
              key: option.value,
              type: 'button',
              className: 'tx-segBtn',
              'data-active': props.value === option.value ? 'true' : undefined,
              'aria-pressed': props.value === option.value,
              disabled: props.disabled === true,
              onClick: () => {
                if (props.disabled !== true && props.value !== option.value) props.onChange(option.value);
              },
            },
            option.label,
          ),
        ),
      );
    }

    function Notice({ notice, onDismiss }) {
      const tone = notice?.tone;
      const canDismiss = tone === 'error' || tone === 'info';
      return h(
        'div',
        { className: 'tx-feedback' },
        h('span', { className: 'tx-srOnly', role: 'status', 'aria-atomic': true },
          tone !== 'error' ? notice?.text : null),
        notice ? h('div', { className: 'tx-notice', 'data-tone': tone },
          h(Icon, { kind: tone === 'ok' ? 'check' : tone === 'error' ? 'warning' : 'info' }),
          h('span', {
            className: 'tx-noticeText',
            role: tone === 'error' ? 'alert' : undefined,
            'aria-hidden': tone === 'error' ? undefined : true,
          }, notice.text),
          canDismiss ? h('button', {
            type: 'button', className: 'tx-noticeDismiss',
            'aria-label': t('dismissNotice'), title: t('dismissNotice'), onClick: onDismiss,
          }, h(Icon, { kind: 'close' })) : null,
        ) : null,
      );
    }

    function Chevron(props) {
      return h(
        'svg',
        {
          className: 'tx-chevron',
          width: 12,
          height: 12,
          viewBox: '0 0 12 12',
          'aria-hidden': 'true',
          'data-open': props.open === true ? 'true' : undefined,
        },
        h('path', {
          d: 'M4.5 2.5 8 6l-3.5 3.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      );
    }

    function ToolExposureIcon() {
      return h('svg', {
        className: 'tx-icon', width: 16, height: 16, viewBox: '0 0 24 24',
        fill: 'none', 'aria-hidden': 'true',
      },
      h('path', {
        d: 'M2.5 12C4.8 8.1 8.2 5.75 12 5.75s7.2 2.35 9.5 6.25c-2.3 3.9-5.7 6.25-9.5 6.25S4.8 15.9 2.5 12Z',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinejoin: 'round',
      }),
      h('circle', { cx: 12, cy: 12, r: 2.6, fill: 'currentColor' }));
    }

    function Icon({ kind = 'tools' } = {}) {
      const paths = {
        tools: 'M3 4h6v6H3zM15 4h6v6h-6zM3 16h6v5H3zM15 16h6v5h-6zM5 7h2M17 18h2',
        back: 'm10 6-6 6 6 6M4 12h16',
        search: 'M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15m5.5-2 5 5',
        refresh: 'M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.5-1L20 9M4 15l2.4 3A7 7 0 0 0 18 17',
        official: 'M12 3 4 6v6c0 4.5 8 9 8 9s8-4.5 8-9V6l-8-3Zm-4 9 3 3 5-6',
        core: 'M12 2 2 7l10 5 10-5-10-5Zm-10 10 10 5 10-5M2 17l10 5 10-5',
        mcp: 'M5 4h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 10h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM7 7.5h.1M7 17.5h.1',
        eye: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
        check: 'm5 12 4 4L19 6',
        warning: 'M12 3 2.5 20h19L12 3Zm0 6v4m0 3h.01',
        info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-1v5m0-8h.01',
        close: 'm6 6 12 12M18 6 6 18',
      };
      return h('svg', { className: 'tx-icon', width: 16, height: 16, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('path', { d: paths[kind] || paths.tools }));
    }

    function pluginImage(src) {
      if (typeof src !== 'string' || !/^data:image\/(?:svg\+xml|png|jpeg|webp);base64,/.test(src)) return null;
      return h('img', {
        className: 'tx-pluginImage', src, alt: '', hidden: true,
        onLoad: (event) => { event.currentTarget.hidden = false; },
        onError: (event) => { event.currentTarget.hidden = true; },
      });
    }

    /* ------------------------------------------------------------------ */
    /* 页面                                                                */
    /* ------------------------------------------------------------------ */

    function ToolExposurePage(props = {}) {
      const memory = props.memory;
      const cached = memory?.snapshot;
      const restored = cached?.dirty || cached?.addForm || cached?.renameForm || memory?.pendingSave || memory?.awaitingSnapshot ? cached : null;
      const [phase, setPhase] = React.useState(restored?.inventory ? 'ready' : 'loading');
      const [inventory, setInventory] = React.useState(restored?.inventory || null);
      const [draft, setDraft] = React.useState(restored?.draft || null);
      // 最近一次“已保存/已加载”的草稿快照，用于脏检测与放弃修改。
      // 保存成功后立即更新它：即使随后的重扫失败（Host 热重载窗口），界面也不该同时
      // 显示“已保存”和“有未保存的修改”。
      const [baseline, setBaseline] = React.useState(restored?.baseline || null);
      const [configVersion, setConfigVersion] = React.useState(restored?.configVersion ?? null);
      const [busy, setBusy] = React.useState(memory?.pendingSave?.action || '');
      const [notice, setNotice] = React.useState(restored?.notice || null);
      const [errorText, setErrorText] = React.useState('');
      const [selectedRole, setSelectedRole] = React.useState(cached?.selectedRole || '');
      const [expanded, setExpanded] = React.useState(cached?.expanded || {});
      const [filteredExpanded, setFilteredExpanded] = React.useState(cached?.filteredExpanded || {});
      const [toolQuery, setToolQuery] = React.useState(cached?.toolQuery || '');
      const [roleQuery, setRoleQuery] = React.useState(cached?.roleQuery || '');
      const [visibility, setVisibility] = React.useState(cached?.visibility || 'all');
      const filterActive = toolQuery.trim() !== '' || visibility !== 'all';
      const shownExpansion = filterActive ? filteredExpanded : expanded;
      const setShownExpansion = filterActive ? setFilteredExpanded : setExpanded;
      const [manageOpen, setManageOpen] = React.useState(Boolean(restored?.addForm || restored?.renameForm));
      const [addForm, setAddForm] = React.useState(restored?.addForm ?? null);
      const [liftConfirm, setLiftConfirm] = React.useState(false);
      const [showEffective, setShowEffective] = React.useState(false);
      const [renameForm, setRenameForm] = React.useState(restored?.renameForm ?? null);
      const mounted = React.useRef(true);
      const seq = React.useRef(0);
      const draftRef = React.useRef(null);
      const formRef = React.useRef(false);
      const savingRef = React.useRef(Boolean(memory?.pendingSave));
      draftRef.current = draft;
      formRef.current = Boolean(addForm || renameForm);

      React.useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          seq.current += 1;
        };
      }, []);

      const updateCatalog = React.useCallback((payload, initial) => {
        const roleIds = (Array.isArray(payload.roles) ? payload.roles : [])
          .filter((role) => isObject(role) && typeof role.id === 'string' && role.id !== '')
          .map((role) => role.id);
        setInventory(payload);
        // Never move the editor to another role under the user's cursor.
        // An absent selection can resume when the same preset is reloaded.
        setSelectedRole((current) => current && (!initial || roleIds.includes(current)) ? current : roleIds[0] || '');
      }, []);

      const applyInventory = React.useCallback((payload, { initial, manual, keepDraft } = {}) => {
        const nextDraft = draftFromInventory(payload);
        const version = typeof payload.configVersion === 'string' ? payload.configVersion : null;
        const confirmation = memory?.awaitingSnapshot;
        if (confirmation) {
          // 同时保护初次加载、手工扫描和后台回读，旧 Host handler 不能回滚已保存策略。
          const externalUpdate = manual && version !== null && confirmation.baseVersion !== null
            && version !== confirmation.baseVersion;
          if (!externalUpdate && !matchesSavedConfig(payload, confirmation, nextDraft)) return false;
          memory.awaitingSnapshot = null;
          setNotice((current) => current?.kind === 'rescanWaiting' ? null : current);
        }
        updateCatalog(payload, initial);
        if (keepDraft) return true;
        setDraft(nextDraft);
        setBaseline(nextDraft);
        setConfigVersion(version);
        setAddForm(null);
        setRenameForm(null);
        setPhase('ready');
        setErrorText('');
        return true;
      }, [memory, updateCatalog]);

      const load = React.useCallback(async () => {
        const token = ++seq.current;
        setPhase('loading');
        setErrorText('');
        try {
          const payload = await requestJson(ROUTE_INVENTORY);
          if (!mounted.current || token !== seq.current) return;
          applyInventory(payload, { initial: true });
        } catch (error) {
          if (!mounted.current || token !== seq.current) return;
          setErrorText(errorTextOf(error));
          setPhase('error');
        }
      }, [applyInventory]);

      React.useEffect(() => {
        if (!restored?.inventory) void load();
      }, [load]);

      // 成功提示自动消失，其他提示可手动关闭。
      React.useEffect(() => {
        if (notice === null || notice.tone !== 'ok') return undefined;
        const timer = setTimeout(() => {
          if (mounted.current) setNotice(null);
        }, NOTICE_TTL_MS);
        return () => clearTimeout(timer);
      }, [notice]);

      // 保存后的重扫：Host 的配置行重载是异步的，旧 handler 在重载完成前仍会用旧 config
      // 应答 /inventory。只有服务端快照与刚 POST 的草稿一致时才应用，否则继续重试；
      // 这样不会用旧配置覆盖界面（否则用户下一次保存会把上一次保存抹掉）。
      const refreshAfterSave = React.useCallback(
        async (confirmation) => {
          const token = seq.current;
          const stillCurrent = () => mounted.current && token === seq.current
            && (!memory || memory.awaitingSnapshot === confirmation);
          for (let attempt = 0; attempt < RESCAN_RETRIES + 1; attempt += 1) {
            await wait(attempt === 0 ? SAVE_RESCAN_DELAY_MS : RESCAN_RETRY_MS);
            if (!stillCurrent()) return;
            try {
              const payload = await requestJson(ROUTE_INVENTORY);
              if (!stillCurrent()) return;
              if (!matchesSavedConfig(payload, confirmation)) continue;
              if (memory) memory.awaitingSnapshot = null;
              setNotice((current) => current?.kind === 'rescanWaiting' ? null : current);
              // 保存确认按规范化规则匹配，保护新输入则须比较原始草稿（含空格和分隔符）。
              if (draftRef.current === null) return;
              applyInventory(payload, { keepDraft: formRef.current
                || stableSnapshot(draftRef.current) !== confirmation.rawSnapshot });
              return;
            } catch {
              if (!stillCurrent()) return;
            }
          }
        },
        [applyInventory, memory],
      );

      React.useEffect(() => {
        // 保存可能在离开页面后完成。保留已提交策略，直到 Host 确认加载了同一版本。
        if (memory?.awaitingSnapshot) void refreshAfterSave(memory.awaitingSnapshot);
      }, [memory, refreshAfterSave]);

      /* --------------------------- 草稿修改 --------------------------- */

      const updateDraft = (updater) => {
        setDraft((current) => {
          if (current === null) return current;
          const next = updater(current);
          return isObject(next) ? next : current;
        });
        setNotice((current) => current?.tone === 'info' ? current : null);
      };

      const changeUnlisted = (value) => {
        updateDraft((current) => ({ ...current, unlisted: value === 'closed' ? 'closed' : 'open' }));
      };

      // Undoing the last edit on an inherited role must not silently pin
      // its mode. Explicitly configured roles keep their own baseline.
      const withRole = (current, roleId, entry) => {
        const original = baseline ? roleEntryOf(baseline, roleId) : null;
        const fallback = current.unlisted === 'closed' ? 'allow' : 'open';
        const roles = { ...current.roles };
        if (!original?.configured && entry.mode === fallback
          && !Object.keys(entry.groups).length && !Object.keys(entry.tools).length) {
          if (original) roles[roleId] = original;
          else delete roles[roleId];
        } else {
          roles[roleId] = entry;
        }
        return { ...current, roles };
      };

      const changeMode = (roleId, mode) => {
        const nextMode = mode === 'allow' ? 'allow' : 'open';
        updateDraft((current) => {
          const stored = roleEntryOf(current, roleId);
          const configured = isObject(stored) && stored.configured === true;
          const fallback = current.unlisted === 'closed' ? 'allow' : 'open';
          // 未配置的角色点「已选中的默认项」不应物化配置，否则会悄悄脱离全局默认。
          if (!configured && nextMode === fallback) return current;
          const entry = ensureRoleEntry(current, roleId);
          return withRole(current, roleId, { ...entry, mode: nextMode });
        });
      };

      const toggleGroup = (roleId, groupId, tools) => {
        if (!Array.isArray(tools) || tools.length === 0) return;
        updateDraft((current) => {
          const entry = ensureRoleEntry(current, roleId);
          const providers = catalogs.roles.get(roleId).index.providers;
          const promptAllowed = !groupId.startsWith('@mcp/') || baselineToolVisible(entry.mode, entry.groups[groupId]);
          const all = promptAllowed && tools.every(name => isToolVisible(entry.mode, groupId, entry, name, providers.get(name)));
          const desired = all ? 'off' : 'on';
          const baseline = inheritedGroupValue(groupId, entry.groups) ?? (entry.mode === 'allow' ? 'off' : 'on');
          const groups = { ...entry.groups };
          // 与基线一致时删掉覆盖，避免 off→on 往返留下粘性配置（脏标记也回不去）。
          if (desired === baseline) delete groups[groupId];
          else groups[groupId] = desired;
          const nextTools = { ...entry.tools };
          for (const name of tools) {
            delete nextTools[name];
            if (groupId === CORE_GROUP) delete groups['@plugin/' + providers.get(name).plugin];
          }
          return withRole(current, roleId, { ...entry, groups, tools: nextTools });
        });
      };

      // 零工具 MCP 服务器组的开关：与整组开关同一套「写覆盖 / 删覆盖」语义，
      // 只管理该服务器在系统提示词中的 instructions 与名单条目。
      const toggleServerGroup = (roleId, groupId) => {
        updateDraft((current) => {
          const entry = ensureRoleEntry(current, roleId);
          const state = baselineToolVisible(entry.mode, entry.groups[groupId]) ? 'all' : 'none';
          const desired = state === 'all' ? 'off' : 'on';
          const baseline = entry.mode === 'allow' ? 'off' : 'on';
          const groups = { ...entry.groups };
          if (desired === baseline) delete groups[groupId];
          else groups[groupId] = desired;
          return withRole(current, roleId, { ...entry, groups });
        });
      };

      const toggleTool = (roleId, groupId, name) => {
        updateDraft((current) => {
          const entry = ensureRoleEntry(current, roleId);
          const provider = catalogs.roles.get(roleId).index.providers.get(name);
          const desired = isToolVisible(entry.mode, groupId, entry, name, provider) ? 'off' : 'on';
          const baseline = groupVisible(entry.mode, groupId, entry.groups, provider);
          const nextTools = { ...entry.tools };
          if ((desired === 'on') === baseline) delete nextTools[name];
          else nextTools[name] = desired;
          return withRole(current, roleId, { ...entry, tools: nextTools });
        });
      };

      const changeSource = (id, patch) => {
        updateDraft((current) => {
          const source = current.sources[id];
          if (source === undefined) return current;
          return { ...current, sources: { ...current.sources, [id]: { ...source, ...patch } } };
        });
      };

      // 手改配置可能留下不合法/需要整理的组 id；改名时同步重映射各角色的组覆盖。
      const commitRename = () => {
        if (renameForm === null || draft === null) return;
        const from = renameForm.id;
        const to = asText(renameForm.value);
        if (!SOURCE_ID_PATTERN.test(to)) {
          setNotice({ tone: 'error', text: to === '' ? t('manageIdHint') : fill(t('manageInvalidId'), { id: to }) });
          return;
        }
        if (to !== from && Object.prototype.hasOwnProperty.call(draft.sources, to)) {
          setNotice({ tone: 'error', text: t('manageDuplicateId') });
          return;
        }
        if (to !== from) {
          updateDraft((current) => {
            if (!Object.prototype.hasOwnProperty.call(current.sources, from)) return current;
            const sources = {};
            for (const key of Object.keys(current.sources)) {
              if (key === from) sources[to] = current.sources[from];
              else sources[key] = current.sources[key];
            }
            const roles = {};
            for (const roleId of Object.keys(current.roles)) {
              const role = current.roles[roleId];
              const groups = {};
              for (const groupId of Object.keys(role.groups)) {
                groups[groupId === from ? to : groupId] = role.groups[groupId];
              }
              roles[roleId] = { ...role, groups };
            }
            return { ...current, sources, roles };
          });
        }
        setRenameForm(null);
        setNotice(null);
      };

      const removeSource = (id) => {
        const source = draft !== null ? draft.sources[id] : undefined;
        const label = groupLabel(id, source === undefined ? '' : source.label);
        if (
          typeof window !== 'undefined' &&
          typeof window.confirm === 'function' &&
          !window.confirm(fill(t('removeGroupConfirm'), { label }))
        ) {
          return;
        }
        setRenameForm((current) => (current?.id === id ? null : current));
        updateDraft((current) => {
          const sources = { ...current.sources };
          delete sources[id];
          let detachedTools = [];
          if (!current.discovery) {
            const catalog = inventory?.globalTools ?? inventory?.tools;
            const toolNames = (Array.isArray(catalog) ? catalog : [])
              .filter((tool) => typeof tool?.name === 'string' && tool.name !== '')
              .map((tool) => tool.name);
            const before = buildToolIndex(current, toolNames);
            const after = buildToolIndex({ ...current, sources }, toolNames);
            detachedTools = before.groups.find((group) => group.id === id)?.tools.filter((name) => !after.owner.has(name)) ?? [];
          }
          const roles = {};
          for (const roleId of Object.keys(current.roles)) {
            const role = current.roles[roleId];
            const groups = { ...role.groups };
            delete groups[id];
            const tools = { ...role.tools };
            // A global name can be absent or owned by a preset in another
            // role. Removing this group must not delete that role's override.
            const owner = catalogs.roles.get(roleId)?.index.owner;
            for (const name of detachedTools) if (owner?.get(name) === id) delete tools[name];
            roles[roleId] = { ...role, groups, tools };
          }
          return { ...current, sources, roles };
        });
      };

      const addSource = () => {
        if (addForm === null || draft === null) return;
        const id = asText(addForm.id);
        const label = asText(addForm.label);
        if (!SOURCE_ID_PATTERN.test(id)) {
          setNotice({ tone: 'error', text: fill(t('manageInvalidId'), { id }) });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(draft.sources, id)) {
          setNotice({ tone: 'error', text: t('manageDuplicateId') });
          return;
        }
        const match = splitMatch(addForm.match);
        if (match.length === 0) {
          setNotice({ tone: 'error', text: fill(t('manageEmptyMatch'), { label: label === '' ? id : label }) });
          return;
        }
        if (matchTooLong(match)) {
          setNotice({ tone: 'error', text: t('manageMatchTooLong') });
          return;
        }
        updateDraft((current) => {
          const source = { label: label === '' ? id : label, match: match.join(', ') };
          const sources = {};
          let inserted = false;
          for (const [groupId, existing] of Object.entries(current.sources)) {
            // Preserve first-match semantics while keeping a catch-all from swallowing the new group.
            if (!inserted && splitMatch(existing.match).includes('*')) {
              sources[id] = source;
              inserted = true;
            }
            sources[groupId] = existing;
          }
          if (!inserted) sources[id] = source;
          return { ...current, sources };
        });
        setAddForm(null);
      };

      const editAddForm = (field, value) => {
        setAddForm((current) => {
          if (current === null) return current;
          const next = { ...current, [field]: value };
          if (field === 'id') next.idTouched = true;
          if (field === 'label' && current.idTouched !== true) {
            const slug = slugify(value);
            // 中文名称 slug 为空时给一个可用的默认 id，否则「添加」会永久灰掉。
            next.id = value === '' ? '' : slug !== '' ? slug : nextGroupId(draft === null ? {} : draft.sources);
          }
          return next;
        });
      };

      const toggleExpanded = (groupId) => {
        setShownExpansion((current) => ({
          ...current,
          [groupId]: !(Object.hasOwn(current, groupId) ? current[groupId] : filterActive),
        }));
      };

      /* --------------------------- 派生数据 --------------------------- */

      // Editing a role or switching tabs does not change catalog ownership.
      const catalogs = React.useMemo(() => {
        if (!inventory || !draft) return null;
        const valid = rows => (Array.isArray(rows) ? rows : []).filter(tool =>
          typeof tool?.name === 'string' && tool.name && tool.name !== 'run_code');
        const servers = (inventory.mcpServers ?? []).map(item => item?.name);
        const make = (rows, roleServers = servers, globalNames) => {
          const catalog = catalogForPolicy(draft, valid(rows), globalNames);
          const index = buildToolIndex(draft, catalog.map(tool => tool.name), catalog, roleServers);
          // Preview deferred switches without pretending their names are
          // already registered, or changing the server's prompt decision.
          const deferred = new Map();
          const byGroup = new Map();
          const descriptions = new Map(catalog.map(tool => [tool.name, tool.description || '']));
          if (draft.discovery) for (const tool of catalog) {
            if (!tool.provider?.mcpServer || !Array.isArray(tool.deferredTools)) continue;
            const id = index.owner.get(tool.name);
            if (!byGroup.has(id)) byGroup.set(id, []);
            for (const name of tool.deferredTools) {
              if (index.providers.has(name) || deferred.has(name)) continue;
              byGroup.get(id).push(name);
              deferred.set(name, tool.name);
              descriptions.set(name, fill(t('deferredTool'), { loader: tool.name }));
            }
          }
          for (const group of index.groups) {
            group.switches = byGroup.has(group.id) ? group.tools.concat(byGroup.get(group.id)) : group.tools;
          }
          return { index, descriptions, deferred };
        };
        const global = make(inventory.globalTools ?? inventory.tools);
        const roles = new Map();
        for (const role of inventory.roles ?? []) {
          if (typeof role?.id !== 'string' || !role.id) continue;
          const roleServers = draft.discovery && role.completePrompt ? []
            : draft.discovery && role.scopedServers?.length ? [...servers, ...role.scopedServers] : servers;
          const rows = Object.hasOwn(inventory.roleTools ?? {}, role.id) ? inventory.roleTools[role.id] : null;
          roles.set(role.id, rows ? make(rows, roleServers, global.index.providers)
            : (roleServers === servers ? global : make(inventory.globalTools ?? inventory.tools, roleServers)));
        }
        return { global, roles };
      }, [inventory, draft?.discovery, draft?.sources]);

      const known = React.useMemo(() => inventory && knownRegistrations(inventory), [inventory]);
      const policies = React.useMemo(() => {
        if (!catalogs) return null;
        const roleViews = Object.create(null);
        const inactive = [];
        const rules = serializeDraft(draft);
        const matchProblem = draftProblemOf(draft);
        for (const role of inventory.roles ?? []) {
          if (!catalogs.roles.has(role?.id)) continue;
          const { index, deferred } = catalogs.roles.get(role.id);
          const policy = resolveRolePolicy(rules, role.id, index);
          const { configured, visible, hidden } = policy;
          const overrides = roleEntryOf(rules, role.id);
          // A failed preset mount only has a fallback catalog. Neither a
          // temporary role restriction nor manual mode proves an uninstall.
          if (configured && role.catalogComplete && !role.broken && !matchProblem) {
            const baseRole = baseline ? roleEntryOf(baseline, role.id) : null;
            for (const [key, value] of Object.entries(overrides.groups)) {
              if (baseRole?.groups?.[key] !== value) continue;
              if (Object.hasOwn(draft.sources, key) || known.groups.has(key)) continue;
              if (draft.discovery || !key.startsWith('@')) {
                inactive.push({ roleId: role.id, field: 'groups', key, value });
              }
            }
            for (const [key, value] of Object.entries(overrides.tools)) {
              if (baseRole?.tools?.[key] !== value) continue;
              if (known.hasTool(key)) continue;
              inactive.push({ roleId: role.id, field: 'tools', key, value });
            }
          }
          const allowed = deferred.size ? new Set(visible) : visible;
          for (const [name, loader] of deferred) {
            if (isToolVisible(policy.mode, index.owner.get(loader), overrides, name)) allowed.add(name);
          }
          const groupState = Object.create(null);
          for (const group of index.groups) {
            let count = 0;
            for (const name of group.switches) if (allowed.has(name)) count++;
            groupState[group.id] = { visible: count, total: group.switches.length };
          }
          roleViews[role.id] = {
            index, ...policy, allowed, visibleList: [...visible], hiddenList: [...hidden], groupState,
          };
        }
        return { roles: roleViews, inactive, problems: matchProblem };
      }, [catalogs, inventory, draft, baseline, known]);
      const view = policies && { ...policies, ...(catalogs.roles.get(selectedRole) ?? catalogs.global) };

      const draftSnapshot = React.useMemo(() => (draft === null ? '' : stableSnapshot(draft)), [draft]);
      const baselineSnapshot = React.useMemo(() => (baseline === null ? '' : stableSnapshot(baseline)), [baseline]);
      const dirty = draftSnapshot !== '' && baselineSnapshot !== '' && draftSnapshot !== baselineSnapshot;
      const editable = inventory !== null && inventory.editable !== false;
      const readonlyHint = inventory?.readonlyReason === 'interactive_required' ? t('interactiveRequired')
        : inventory?.readonlyReason === 'missing_entry' ? t('missingEntry') : t('readonlyHint');
      const locked = busy !== '' || !editable;
      const problems = policies?.problems ?? '';
      const roster = (inventory !== null && Array.isArray(inventory.roles) ? inventory.roles : []).filter(
        (role) => isObject(role) && typeof role.id === 'string' && role.id !== '',
      );
      const agentMode = inventory?.agentMode === true || !!presetText('presetAgentName') || roster.some(role => role.legacy);
      const roles = roster.map((role) => ({ ...role, ...roleDisplayText(role, agentMode) }));
      const diagnostics = inventory !== null && Array.isArray(inventory.diagnostics) ? inventory.diagnostics : [];
      const activeRole = selectedRole !== '' ? roles.find((role) => role.id === selectedRole) || null : null;
      const activeView = activeRole !== null && view !== null ? view.roles[activeRole.id] || null : null;
      if (memory && inventory && draft) {
        memory.snapshot = {
          inventory, draft, baseline, configVersion, selectedRole, expanded, filteredExpanded, toolQuery, roleQuery, visibility,
          addForm, renameForm, dirty, notice,
        };
      }

      // A save or reset may finish after navigating away and reopening the panel.
      const followSave = React.useCallback(async (pending) => {
        const reset = pending.action === 'resetConfig';
        try {
          const { postedDraft, confirmation, notice, resetSelection } = await pending.request;
          if (!mounted.current) return;
          if (reset) {
            setDraft(postedDraft);
            setSelectedRole(resetSelection);
            setRoleQuery('');
            setToolQuery('');
            setVisibility('all');
            setAddForm(null);
            setRenameForm(null);
            setLiftConfirm(false);
          }
          setNotice(notice);
          setBaseline(postedDraft);
          setConfigVersion(confirmation.version);
          void refreshAfterSave(confirmation);
        } catch (error) {
          const failure = saveFailureNotice(error, reset);
          if (memory && error?.code === 'config_conflict') memory.awaitingSnapshot = null;
          if (memory?.snapshot) memory.snapshot.notice = failure;
          if (mounted.current) setNotice(failure);
        } finally {
          if (memory?.pendingSave === pending) memory.pendingSave = null;
          savingRef.current = false;
          if (mounted.current) setBusy('');
        }
      }, [refreshAfterSave, memory]);

      React.useEffect(() => {
        if (memory?.pendingSave) void followSave(memory.pendingSave);
      }, [memory, followSave]);

      const save = (action = 'save') => {
        if (savingRef.current || busy !== '' || draft === null) return;
        const reset = action === 'resetConfig';
        if (!editable) {
          setNotice({ tone: 'error', text: readonlyHint });
          return;
        }
        if (reset) {
          if (configVersion === null || !window.confirm?.(t('resetConfigConfirm'))) return;
        } else if (problems !== '') {
          setNotice({ tone: 'error', text: problems });
          return;
        } else if (!dirty) return;
        savingRef.current = true;
        seq.current += 1;
        setBusy(action);
        setNotice(null);
        // Reset bypasses draft validation and never sends legacy rules to the host.
        const postedDraft = reset ? draftFromInventory({ discovery: true }) : JSON.parse(draftSnapshot);
        const rawSnapshot = reset ? stableSnapshot(postedDraft) : draftSnapshot;
        const rules = serializeDraft(postedDraft);
        const snapshot = stableSnapshot(rules);
        const body = reset ? {} : rules;
        if (configVersion !== null) body.configVersion = configVersion;
        const route = reset ? ROUTE_RESET_CONFIG : ROUTE_SAVE;
        const request = requestJson(route, { method: 'POST', body: JSON.stringify(body) }).then((payload) => {
          if (payload.saved !== true) throw new Error(typeof payload.error === 'string' && payload.error !== '' ? payload.error : t('saveFailedShort'));
          const version = typeof payload.configVersion === 'string' ? payload.configVersion : null;
          const confirmation = { snapshot, rawSnapshot, version, baseVersion: configVersion };
          const notice = { tone: 'ok', text: reset ? t('resetConfigDone') : t('saved') };
          const resetSelection = activeRole?.id ?? roles[0]?.id ?? '';
          if (memory) memory.awaitingSnapshot = confirmation;
          if (memory?.snapshot) {
            const savedDraft = reset ? postedDraft : memory.snapshot.draft;
            memory.snapshot = { ...memory.snapshot, draft: savedDraft, baseline: postedDraft, configVersion: version,
              ...(reset ? { selectedRole: resetSelection, roleQuery: '', toolQuery: '', visibility: 'all',
                addForm: null, renameForm: null } : {}),
              dirty: stableSnapshot(savedDraft) !== rawSnapshot, notice };
          }
          return { postedDraft, confirmation, notice, resetSelection };
        });
        const pending = { action, request };
        if (memory) memory.pendingSave = pending;
        void followSave(pending);
      };

      const rescan = React.useCallback(async (background = false) => {
        if (busy !== '' || savingRef.current || !inventory) return;
        if (!background) {
          setBusy('rescan');
          setNotice(null);
        }
        const token = ++seq.current;
        try {
          const payload = await requestJson(ROUTE_INVENTORY);
          if (!mounted.current || token !== seq.current) return;
          const sameVersion = configVersion !== null
            ? payload.configVersion === configVersion
            : stableSnapshot(serializeDraft(draftFromInventory(payload))) === stableSnapshot(serializeDraft(baseline));
          const editing = dirty || draftRef.current !== draft || formRef.current;
          const waitingForReload = memory?.awaitingSnapshot && payload.configVersion === memory.awaitingSnapshot.baseVersion;
          if (editing && !sameVersion && !waitingForReload) {
            if (background || !window.confirm?.(t('rescanDiscard'))) {
              setNotice({ tone: 'error', text: t('saveConflict') });
              return;
            }
          }
          const keepDraft = (editing || background) && sameVersion;
          if (applyInventory(payload, { manual: !background, keepDraft })) {
            if (!background) setNotice({ tone: 'ok', text: keepDraft ? t('rescanKept') : t('rescanDone') });
          } else if (!background && memory?.awaitingSnapshot) {
            setNotice({ tone: 'info', kind: 'rescanWaiting', text: t('rescanWaiting') });
          }
        } catch (error) {
          if (!mounted.current || token !== seq.current) return;
          if (!background) setNotice({ tone: 'error', text: fill(t('rescanFailed'), { error: errorTextOf(error) }) });
        } finally {
          if (mounted.current && token === seq.current) {
            if (!background) setBusy('');
            if (memory?.awaitingSnapshot) void refreshAfterSave(memory.awaitingSnapshot);
          }
        }
      }, [busy, inventory, dirty, draft, baseline, configVersion, applyInventory, memory, refreshAfterSave]);

      // Coalesce Host notifications. A change during a foreground operation
      // gets one read after it finishes, without interrupting a save or scan.
      const [refreshRequested, setRefreshRequested] = React.useState(false);
      React.useEffect(() => {
        let timer;
        const refresh = () => {
          clearTimeout(timer);
          setRefreshRequested(true);
        };
        const schedule = () => {
          clearTimeout(timer);
          timer = setTimeout(refresh, CATALOG_CHANGE_DELAY_MS);
        };
        if (memory) memory.scheduleRefresh = schedule;
        const stopWatching = props.watchServers?.(schedule);
        if (restored && !memory?.pendingSave && !memory?.awaitingSnapshot) refresh();
        window.addEventListener('focus', refresh);
        return () => {
          stopWatching?.();
          clearTimeout(timer);
          if (memory?.scheduleRefresh === schedule) memory.scheduleRefresh = null;
          window.removeEventListener('focus', refresh);
        };
      }, [memory, props.watchServers]);
      React.useEffect(() => {
        if (!refreshRequested || busy || phase === 'loading') return;
        setRefreshRequested(false);
        if (inventory) void rescan(true);
        else void load();
      }, [refreshRequested, busy, phase, inventory, rescan, load]);

      const removeInactive = (items) => {
        updateDraft((current) => {
          const roles = { ...current.roles };
          for (const { roleId, field, key, value } of items) {
            const target = Object.hasOwn(roles, roleId) ? roles[roleId] : null;
            if (!target || target[field]?.[key] !== value) continue;
            if (target === roleEntryOf(current, roleId)) roles[roleId] = ensureRoleEntry(current, roleId);
            delete roles[roleId][field][key];
          }
          return { ...current, roles };
        });
      };

      const liftSessions = React.useCallback(async () => {
        if (busy !== '') return;
        setBusy('lift');
        setNotice(null);
        try {
          const payload = await requestJson(ROUTE_RESET, { method: 'POST', body: '{}' });
          if (!mounted.current) return;
          const count = typeof payload.lifted === 'number' && Number.isFinite(payload.lifted) ? payload.lifted : 0;
          setNotice({ tone: 'ok', text: fill(t('liftDone'), { count: String(count) }) });
        } catch (error) {
          if (!mounted.current) return;
          setNotice({ tone: 'error', text: errorTextOf(error) });
        } finally {
          if (mounted.current) {
            setBusy('');
            setLiftConfirm(false);
          }
        }
      }, [busy]);

      const discard = () => {
        if (baseline === null) return;
        setDraft(JSON.parse(JSON.stringify(baseline)));
        setNotice({ tone: 'ok', text: t('discarded') });
        setAddForm(null);
        setRenameForm(null);
      };

      // 已配置角色恢复成「继承全局默认」：删掉它自己的条目。
      const resetRole = (roleId) => {
        updateDraft((current) => {
          if (!Object.prototype.hasOwnProperty.call(current.roles, roleId)) return current;
          const original = baseline ? roleEntryOf(baseline, roleId) : null;
          const roles = { ...current.roles };
          if (original && !original.configured) roles[roleId] = original;
          else delete roles[roleId];
          return { ...current, roles };
        });
      };

      /* ----------------------------- 状态 ----------------------------- */

      const frame = (content, header = null) => h(
        'section', { className: 'tx-shell', 'aria-label': t('title') },
        header || h('div', { className: 'tx-topbar' },
          h('button', { type: 'button', className: 'tx-btn tx-back', onClick: props.onReturn,
            disabled: typeof props.onReturn !== 'function', title: dirty ? t('draftKept') : t('back') },
          h(Icon, { kind: 'back' }), t('back')),
          dirty ? h('span', { className: 'tx-draftHint' }, t('draftKept')) : null,
        ),
        h('div', { className: 'tx-page' }, content),
        h(Notice, { notice, onDismiss: () => setNotice(null) }),
      );

      if (phase === 'loading' && inventory === null) {
        return frame(h('p', { className: 'tx-state', role: 'status' }, t('loading')));
      }

      if (phase === 'error' || inventory === null || draft === null || view === null) {
        return frame(h(
            'div',
            { className: 'tx-errorCard' },
            h('div', { className: 'tx-errorTitle' }, t('loadFailedTitle')),
            errorText !== '' ? h('div', { className: 'tx-errorText' }, errorText) : null,
            h('p', { className: 'tx-errorHint' }, t('loadFailedHint')),
            h(
              'button',
              { type: 'button', className: 'tx-btn tx-btnPrimary', onClick: () => void load() },
              t('retry'),
            ),
          ));
      }

      /* ----------------------------- 渲染 ----------------------------- */

      const addId = addForm === null ? '' : asText(addForm.id);
      const addMatch = addForm === null ? [] : splitMatch(addForm.match);
      const addMatchTooLong = addForm !== null && matchTooLong(addMatch);
      const addReady =
        addForm !== null &&
        SOURCE_ID_PATTERN.test(addId) &&
        !Object.prototype.hasOwnProperty.call(draft.sources, addId) &&
        addMatch.length > 0 &&
        !addMatchTooLong;
      const addHint =
        addForm === null || addReady
          ? ''
          : addId === ''
            ? t('manageIdHint')
            : !SOURCE_ID_PATTERN.test(addId)
              ? fill(t('manageInvalidId'), { id: addId })
              : Object.prototype.hasOwnProperty.call(draft.sources, addId)
                ? t('manageDuplicateId')
                : addMatch.length === 0
                  ? fill(t('manageEmptyMatch'), { label: asText(addForm.label) === '' ? addId : asText(addForm.label) })
                  : t('manageMatchTooLong');

      const visibleRoles = roles.filter((role) => `${role.id} ${role.displayName} ${role.displayDescription}`.toLowerCase().includes(roleQuery.trim().toLowerCase()));
      const roleCards = visibleRoles.map((role) => {
        const roleView = view.roles[role.id] || { index: view.index, mode: 'open', configured: false, visibleList: [], hiddenList: [] };
        const roleName = role.displayName;
        const modeLabel = roleView.mode === 'allow' ? t('modeAllow') : t('modeOpen');
        const meta = fill(t('roleMeta'), {
          mode: modeLabel,
          visible: String(roleView.visibleList.length),
          managed: String(roleView.index.managed.length),
        });
        return h(
          'button',
          {
            key: role.id,
            type: 'button',
            className: 'tx-roleCard',
            'data-active': role.id === selectedRole ? 'true' : undefined,
            'aria-pressed': role.id === selectedRole,
            title: role.displayDescription || role.id,
            onClick: () => setSelectedRole(role.id),
          },
          h(
            'span',
            { className: 'tx-roleHead' },
            h('span', { className: 'tx-roleName', title: roleName }, roleName),
            role.isDefault === true ? h('span', { className: 'tx-tag' }, t('roleDefault')) : null,
            role.hiddenFromPicker ? h('span', { className: 'tx-tag', title: t('roleHiddenHint') }, t('roleHidden')) : null,
            role.broken ? h('span', { className: 'tx-tag tx-tagDanger', title: role.broken }, t('roleBroken')) : null,
          ),
          h('code', { className: 'tx-roleId', title: role.id }, role.id),
          h('span', { className: 'tx-roleDesc', title: role.displayDescription || undefined }, role.displayDescription || t('roleNoDescription')),
          h('span', { className: 'tx-roleMeta' }, meta),
          h('span', { className: 'tx-meter', 'aria-hidden': true },
            h('span', { style: { width: (100 * roleView.visibleList.length / Math.max(1, roleView.index.managed.length)) + '%' } })),
        );
      });

      const packageMetadata = (Array.isArray(inventory.providerMetadata) ? inventory.providerMetadata : []).map((item) => ({
        title: packageDisplayText(item?.title),
        icon: item?.icon,
      }));
      const providers = new Map();
      for (const [name, identity] of view.index.providers) {
        if (!identity?.plugin) continue;
        const bundle = packageMetadata[identity.packageMeta];
        const module = packageMetadata[identity.moduleMeta];
        const bundleTitle = bundle?.title && bundle.title !== identity.plugin ? bundle.title : module?.title || identity.plugin;
        providers.set(name, {
          ...identity,
          bundleTitle,
          bundleIcon: bundle?.icon || module?.icon,
          title: module?.title || bundleTitle,
          icon: module?.icon || bundle?.icon,
        });
      }

      const query = toolQuery.trim().toLowerCase();
      // Unmatched custom groups remain editable in Advanced settings. A
      // server with no tools still controls its instructions and resources.
      const activeGroups = view.index.groups.filter(group => group.switches.length || group.kind === 'mcp');
      const filteredGroups = activeGroups.map((group) => {
        const first = providers.get(group.tools[0]);
        const provider = group.kind !== 'core' && group.kind !== 'mcp' && first
          && group.tools.every((name) => providers.get(name)?.plugin === first.plugin) ? first : null;
        const label = (group.kind === 'plugin' || group.kind === 'official') && provider
          ? provider.bundleTitle : groupLabel(group.id, group.label);
        const groupMatch = label.toLowerCase().includes(query);
        const matchingTools = group.switches.filter((name) => {
          const visible = activeView?.allowed.has(name) === true;
          if (visibility === 'visible' && !visible || visibility === 'hidden' && visible) return false;
          const source = providers.get(view.deferred.get(name) ?? name);
          return groupMatch || [
            name, view.descriptions.get(name), source?.plugin, source?.module, source?.bundleTitle, source?.title,
          ].some((text) => typeof text === 'string' && text.toLowerCase().includes(query));
        });
        // 零工具的 MCP 服务器组：按服务器提示词可见性参与筛选，而不是按工具。
        const serverOnly = group.kind === 'mcp' && group.tools.length === 0;
        const serverState = serverOnly && activeView !== null
          ? (serverVisibleInView(activeView, group.id.slice(5)) ? 'all' : 'none')
          : null;
        const serverPass = serverState !== null && groupMatch
          && (visibility === 'all' || (visibility === 'visible' ? serverState === 'all' : serverState !== 'all'));
        const open = Object.hasOwn(shownExpansion, group.id) ? shownExpansion[group.id] : filterActive;
        return { ...group, label, provider, matchingTools, open, serverOnly, serverState, serverPass };
      }).filter((group) => !filterActive || (group.serverOnly ? group.serverPass : group.matchingTools.length > 0));
      const matchingCount = filteredGroups.reduce((sum, group) => sum + group.matchingTools.length, 0);
      const expandableGroups = filteredGroups.filter((group) => group.matchingTools.length > 0);
      const hasCollapsedGroup = expandableGroups.some((group) =>
        !group.open || shownExpansion['section:' + (group.kind || 'custom')] === false);
      const hasOpenGroup = filteredGroups.some((group) => group.open);
      const expandGroups = open => setShownExpansion(current => {
        const next = { ...current };
        for (const group of filteredGroups) {
          next[group.id] = open;
          if (open) delete next['section:' + (group.kind || 'custom')];
        }
        return next;
      });
      const hasManageableTools = activeGroups.length > 0;
      const renderGroup = (group) => {
        const isOpen = group.open;
        let detail;
        if (group.kind === 'plugin' || group.kind === 'official') {
          const pkg = group.provider?.plugin;
          detail = pkg !== group.label ? pkg : '';
        } else if (group.kind === 'core') {
          detail = t('coreHint');
        } else if (group.kind === 'mcp') {
          detail = t('mcpServer');
          if (activeView && !group.serverOnly) {
            detail += ' · ' + (serverVisibleInView(activeView, group.id.slice(5)) ? t('promptShown') : t('promptHidden'));
          }
        } else if (group.automatic) {
          detail = t('automaticGroup');
        } else {
          detail = [group.provider?.bundleTitle, ...group.match].filter(Boolean).join(' · ');
        }
        const stats = activeView !== null ? activeView.groupState[group.id] : { visible: 0, total: 0 };
        // 零工具服务器组的状态来自组覆盖与 mode 基线（提示词可见性），
        // 有工具的组仍按组内工具可见数计算。
        const promptHidden = group.kind === 'mcp' && activeView && !serverVisibleInView(activeView, group.id.slice(5));
        const state = group.serverOnly
          ? (group.serverState ?? 'none')
          : !stats?.visible ? 'none' : stats.visible === stats.total && !promptHidden ? 'all' : 'partial';
        const stateLabel =
          group.serverOnly && group.serverState !== null
            ? (group.serverState === 'all' ? t('toolVisible') : t('toolHidden'))
            : stats === undefined || stats.total === 0
              ? '—'
              : state === 'all'
                ? t('toolVisible')
                : state === 'partial'
                  ? t('groupPartial')
                  : t('toolHidden');
        return h(
          'div',
          { key: group.id, className: 'tx-toolGroup', 'data-open': isOpen, 'data-kind': group.kind || 'custom' },
          h(
            'div',
            { className: 'tx-groupRow', 'data-kind': group.kind || 'custom' },
            h(
              'button',
              {
                type: 'button',
                className: 'tx-groupMain',
                'aria-expanded': isOpen,
                onClick: () => toggleExpanded(group.id),
              },
              h('span', { className: 'tx-groupIcon', 'aria-hidden': true },
                h(Icon, { kind: group.kind }),
                pluginImage(group.provider?.bundleIcon)),
              h(
                'span',
                { className: 'tx-groupText' },
                h('span', { className: 'tx-groupName', title: group.label }, group.label),
                h(
                  'span',
                  { className: 'tx-groupMeta' },
                  detail ? h('span', { className: 'tx-groupSource', title: detail }, detail) : null,
                  detail ? h('span', { className: 'tx-dot' }, '·') : null,
                  !group.serverOnly
                    ? h('span', { className: 'tx-groupCount' }, countText('groupTools', group.switches.length))
                    : null,
                  group.serverOnly ? h('span', { className: 'tx-sectionMeta' }, t('mcpPromptOnly')) : null,
                ),
              ),
              h(Chevron, { open: isOpen }),
            ),
            h(
              'span',
              { className: 'tx-groupEnd' },
              h('span', { className: 'tx-groupState', 'data-state': state },
                state === 'partial' ? stateLabel + ' · ' + stats.visible + '/' + stats.total : stateLabel),
              h(Switch, {
                checked: state === 'all',
                mixed: state === 'partial',
                disabled: locked || activeRole === null,
                label: `${group.label} · ${activeRole === null ? '' : activeRole.displayName}`,
                onChange: () => {
                  if (activeRole === null) return;
                  if (group.serverOnly) toggleServerGroup(activeRole.id, group.id);
                  else toggleGroup(activeRole.id, group.id, group.switches);
                },
              }),
            ),
          ),
          isOpen
            ? h(
                'div',
                { className: 'tx-toolList' },
                group.serverOnly
                  ? h('div', { className: 'tx-toolEmpty' }, t('mcpPromptOnly'))
                  : group.matchingTools.map((name) => {
                      const provider = providers.get(view.deferred.get(name) ?? name);
                      return h(
                        'div',
                        { key: name, className: 'tx-toolRow' },
                        h(
                          'span',
                          { className: 'tx-toolText' },
                          h('span', { className: 'tx-toolName', title: name }, name),
                          h(
                            'span',
                            { className: 'tx-toolDesc', title: view.descriptions.get(name) || undefined },
                            view.descriptions.get(name) || '',
                          ),
                          h(
                            'span',
                            { className: 'tx-toolProvider', title: provider?.module || provider?.plugin },
                            pluginImage(provider?.icon),
                            h('span', { className: 'tx-toolDesc' }, provider
                              ? fill(t('providerLabel'), { plugin: provider.title })
                              : t('unknownProvider')),
                          ),
                        ),
                        h(Switch, {
                          checked: activeView !== null && activeView.allowed.has(name),
                          disabled: locked || activeRole === null,
                          label: name,
                          onChange: () => {
                            if (activeRole !== null) toggleTool(activeRole.id, group.id, name);
                          },
                        }),
                      );
                    }),
              )
            : null,
        );
      };

      const sections = [
        ['core', null], ['official', t('extensions')], ['plugin', t('thirdParty')],
        ['mcp', t('servers')], ['custom', t('customSection')], ['unknown', t('unknownProvider')],
      ];
      const groupRows = sections.map(([kind, title]) => {
        const groups = filteredGroups.filter(group => (group.kind || 'custom') === kind);
        if (!groups.length) return null;
        // Category disclosure is independent of both plugin expansion and policy.
        const key = 'section:' + kind;
        const open = !title || shownExpansion[key] !== false;
        return h('section', { key, className: 'tx-category', 'data-kind': kind },
          title ? h('button', {
            type: 'button', className: 'tx-categoryHead', 'aria-expanded': open,
            onClick: () => setShownExpansion(current => ({ ...current, [key]: !open })),
          }, h(Chevron, { open }), title, h('span', { className: 'tx-categoryCount' }, String(groups.length))) : null,
          open ? h('div', { className: 'tx-categoryBody' }, groups.map(renderGroup)) : null);
      });
      const ungrouped = view.index.ungrouped;

      const activeName = activeRole === null ? '' : activeRole.displayName;
      const activeMode = activeView === null ? 'open' : activeView.mode;
      const legacyOfficial = draft.discovery && roleEntryOf(draft, selectedRole)?.groups?.['@official'];
      const headerStatus = busy === 'save' ? t('saving')
        : busy === 'resetConfig' ? t('resettingConfig')
        : busy === 'rescan' ? t('rescanning') : dirty ? t('unsaved') : t('intro');

      const header = h(
          'header',
          { className: 'tx-head' },
          h(
            'div',
            { className: 'tx-headText' },
            h('h2', { className: 'tx-title' }, h(Icon, { kind: 'eye' }), t('title')),
            h('p', { className: 'tx-intro', title: headerStatus, 'data-state': dirty && busy === '' ? 'dirty' : undefined }, headerStatus),
          ),
          h('button', { type: 'button', className: 'tx-btn tx-back', onClick: props.onReturn,
            disabled: typeof props.onReturn !== 'function', 'aria-label': t('back'), title: dirty ? t('draftKept') : t('back') },
            h(Icon, { kind: 'back' }), h('span', null, t('back'))),
          h(
            'div',
            { className: 'tx-toolbar' },
            h('button', {
              type: 'button', className: 'tx-btn tx-btnSm tx-btnDanger', disabled: locked || configVersion === null,
              'aria-busy': busy === 'resetConfig', onClick: () => save('resetConfig'),
            }, t('resetConfig')),
            h(
              'button',
              {
                type: 'button', className: 'tx-btn tx-btnOutline', disabled: busy !== '',
                'aria-busy': busy === 'rescan', onClick: () => void rescan(),
              },
              h(Icon, { kind: 'refresh' }),
              t('rescan'),
            ),
            h(
              'button',
              { type: 'button', className: 'tx-btn tx-btnSm', disabled: busy !== '' || !dirty, onClick: discard },
              t('discard'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tx-btn tx-btnPrimary',
                // 有校验问题时不禁用保存：点击后显示校验提示，比一个
                // 只能 hover 才看到原因的禁用按钮更可诊断。
                disabled: locked || !dirty || !editable,
                'aria-busy': busy === 'save',
                title: !editable ? readonlyHint : problems !== '' ? problems : undefined,
                onClick: () => save(),
              },
              t('save'),
            ),
          ),
        );

      return frame(h(React.Fragment, null,

        !editable ? h('p', { className: 'tx-hint' }, readonlyHint) : null,
        diagnostics.length > 0
          ? h(
              'div',
              { className: 'tx-warnCard' },
              h('div', { className: 'tx-warnTitle' }, t('diagnosticsTitle')),
              h(
                'ul',
                { className: 'tx-warnList' },
                diagnostics.map((item, index) =>
                  h('li', { key: `diag-${index}` }, isObject(item) && typeof item.text === 'string' ? item.text : String(item)),
                ),
              ),
            )
          : null,

        h('div', { className: 'tx-workspace' },
        // 角色卡片
        h(
          'section',
          { className: 'tx-section tx-rolePanel' },
          h(
            'div',
            { className: 'tx-sectionHead' },
            h('h3', { className: 'tx-sectionTitle' }, t('rolesTitle')),
            h('span', { className: 'tx-sectionMeta' }, `${roles.length}`),
          ),
          h('label', { className: 'tx-search' }, h(Icon, { kind: 'search' }),
            h('input', { type: 'search', value: roleQuery, placeholder: t('roleSearch'), 'aria-label': t('roleSearch'),
              onChange: (event) => setRoleQuery(event.target.value) })),
          visibleRoles.length === 0
            ? h('p', { className: 'tx-empty' }, roles.length === 0 ? t('roleEmpty') : t('roleNoMatch'))
            : h('div', { className: 'tx-roleGrid' }, roleCards),
        ),

        h('div', { className: 'tx-editor' },
        // 选中角色详情
        activeRole === null
          ? h('p', { className: 'tx-hint' }, t('editHint'))
          : h(
              'section',
              { className: 'tx-section tx-policyCard' },
              h('div', { className: 'tx-overview' },
              h(
                'div',
                { className: 'tx-detailHead' },
                h('div', { className: 'tx-roleIdentity' },
                  h('h3', { className: 'tx-sectionTitle', title: activeName }, activeName),
                  h('code', { className: 'tx-roleId', title: activeRole.id }, activeRole.id)),
                h(
                  'span',
                  { className: 'tx-detailActions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tx-btn tx-btnSm',
                      'data-unavailable': !activeView.configured || undefined,
                      disabled: locked || !activeView.configured,
                      title: t('roleResetHint'),
                      onClick: () => resetRole(activeRole.id),
                    },
                    t('roleReset'),
                  ),
                ),
              ),

              h('p', { className: 'tx-roleSummary', title: activeRole.displayDescription || undefined },
                activeRole.displayDescription || t('roleNoDescription')),

              h('div', { className: 'tx-stats' },
                h('div', { className: 'tx-stat', 'data-tone': 'visible' },
                  h('span', { className: 'tx-statValue' }, String(activeView.visibleList.length)),
                  h('span', { className: 'tx-statLabel' }, countText('statVisible', activeView.visibleList.length))),
                h('div', { className: 'tx-stat', 'data-tone': 'hidden' },
                  h('span', { className: 'tx-statValue' }, String(activeView.hiddenList.length)),
                  h('span', { className: 'tx-statLabel' }, countText('statHidden', activeView.hiddenList.length))),
                h('div', { className: 'tx-stat' },
                  h('span', { className: 'tx-statValue' }, String(activeGroups.length)),
                  h('span', { className: 'tx-statLabel' }, countText('statGroups', activeGroups.length))),
                h('span', { className: 'tx-meter', 'aria-hidden': true },
                  h('span', { style: { width: 100 * activeView.visible.size / Math.max(1, view.index.managed.length) + '%' } })),
              ),

              // 基线
              h(
                'div',
                { className: 'tx-row' },
                h(
                  'div',
                  { className: 'tx-rowText' },
                  h('div', { className: 'tx-rowTitle' }, t('baselineTitle')),
                  h(
                    'div',
                    { className: 'tx-rowDesc' },
                    activeMode === 'allow' ? t('baselineDescAllow') : t('baselineDescOpen'),
                  ),
                ),
                h(Segmented, {
                  value: activeMode,
                  disabled: locked,
                  ariaLabel: t('baselineTitle'),
                  options: [
                    { value: 'open', label: t('modeOpen') },
                    { value: 'allow', label: t('modeAllow') },
                  ],
                  onChange: (value) => changeMode(activeRole.id, value),
                }),
              ),

              draft.discovery && activeRole.rootRestricted === true
                ? h('div', { className: 'tx-row' },
                  h('div', { className: 'tx-rowDesc' }, t('presetRestrictedHint')))
                : null,

              // 工具组
              legacyOfficial ? h('div', { className: 'tx-row' },
                h('div', { className: 'tx-rowDesc' }, fill(t('legacyOfficial'), {
                  state: t(legacyOfficial === 'on' ? 'toolVisible' : 'toolHidden'),
                })),
                h('button', { type: 'button', className: 'tx-btn tx-btnSm', disabled: locked,
                  onClick: () => removeInactive([{ roleId: activeRole.id, field: 'groups', key: '@official', value: legacyOfficial }]),
                }, t('followMode'))) : null),
              h('div', { className: 'tx-toolControls' },
                h('label', { className: 'tx-search' }, h(Icon, { kind: 'search' }),
                  h('input', { type: 'search', value: toolQuery, placeholder: t('toolSearch'), 'aria-label': t('toolSearch'),
                    onChange: (event) => { setToolQuery(event.target.value); setFilteredExpanded({}); } })),
                h(Segmented, { value: visibility, ariaLabel: t('filterLabel'), options: [
                  { value: 'all', label: t('filterAll') },
                  { value: 'visible', label: t('filterVisible') },
                  { value: 'hidden', label: t('filterHidden') },
                ], onChange: (value) => { setVisibility(value); setFilteredExpanded({}); } }),
                h('div', { className: 'tx-expandActions' },
                  h('div', { className: 'tx-subHead' }, t('groupsTitle')),
                  h('div', { className: 'tx-matchSummary' },
                    h('span', { className: 'tx-sectionMeta', role: 'status' },
                      filterActive ? countText('matchCount', matchingCount) : countText('toolCount', matchingCount)),
                    filterActive && matchingCount > 0
                      ? h('details', {
                          className: 'tx-filterHelp',
                          onBlur: (event) => {
                            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
                          },
                        },
                        h('summary', { title: t('filterHint'), 'aria-label': t('filterHint') },
                          h(Icon, { kind: 'info' }),
                          h('span', { className: 'tx-filterHint', 'aria-hidden': true }, t('filterHint'))),
                        h('span', { className: 'tx-filterPopover' }, t('filterHint')))
                      : null),
                  h('button', { type: 'button', className: 'tx-btn tx-btnSm', disabled: !hasCollapsedGroup,
                    onClick: () => expandGroups(true) }, t('expandAll')),
                  h('button', { type: 'button', className: 'tx-btn tx-btnSm', disabled: !hasOpenGroup,
                    onClick: () => expandGroups(false) }, t('collapseAll'))),
              ),
              !hasManageableTools ? h('p', { className: 'tx-empty' }, t('noGlobalTools')) : null,
              h('div', { className: 'tx-groups' }, groupRows),
              filterActive && hasManageableTools && filteredGroups.length === 0 ? h('div', { className: 'tx-emptyResults' },
                h(Icon, { kind: 'search' }), h('p', { className: 'tx-empty' }, t('noMatches')),
                h('button', { type: 'button', className: 'tx-btn tx-btnSm tx-btnOutline', onClick: () => {
                  setToolQuery(''); setVisibility('all'); setFilteredExpanded({});
                } }, t('clearFilters'))) : null,

              // 最终可见清单
              h(
                'button',
                {
                  type: 'button',
                  className: 'tx-disclosure',
                  'aria-expanded': showEffective,
                  onClick: () => setShowEffective(!showEffective),
                },
                h(Chevron, { open: showEffective }),
                t('effectiveTitle'),
              ),
              showEffective
                ? h(
                    'div',
                    { className: 'tx-effective' },
                    h(
                      'div',
                      { className: 'tx-effectiveCol' },
                      h(
                        'div',
                        { className: 'tx-effectiveHead' },
                        fill(t('effectiveVisible'), { count: String(activeView.visibleList.length) }),
                      ),
                      activeView.visibleList.length === 0
                        ? h('span', { className: 'tx-hint' }, t('effectiveNone'))
                        : h(
                            'ul',
                            { className: 'tx-chips' },
                            activeView.visibleList.map((name) => h('li', { key: `on-${name}`, className: 'tx-chip' }, name)),
                          ),
                    ),
                    h(
                      'div',
                      { className: 'tx-effectiveCol' },
                      h(
                        'div',
                        { className: 'tx-effectiveHead' },
                        fill(t('effectiveHidden'), { count: String(activeView.hiddenList.length) }),
                      ),
                      activeView.hiddenList.length === 0
                        ? h('span', { className: 'tx-hint' }, t('effectiveNone'))
                        : h(
                            'ul',
                            { className: 'tx-chips' },
                            activeView.hiddenList.map((name) =>
                              h('li', { key: `off-${name}`, className: 'tx-chip tx-chipOff' }, name),
                            ),
                          ),
                    ),
                  )
                : null,
            ),

        // 未归组
        !draft.discovery || ungrouped.length > 0 ? h(
          'section',
          { className: 'tx-section' },
          h(
            'div',
            { className: 'tx-sectionHead' },
            h('h3', { className: 'tx-sectionTitle' }, t('ungroupedTitle')),
            h('span', { className: 'tx-sectionMeta' }, `${ungrouped.length}`),
          ),
          h('p', { className: 'tx-sectionIntro' }, t('ungroupedHint')),
          ungrouped.length === 0
            ? h('p', { className: 'tx-empty' }, t('ungroupedEmpty'))
            : h(
                'ul',
                { className: 'tx-chips' },
                ungrouped.map((name) =>
                  h('li', { key: name, className: 'tx-chip', title: view.descriptions.get(name) || undefined }, name),
                ),
              ),
        ) : null,

        h('details', { className: 'tx-advanced' },
          h('summary', { className: 'tx-advancedSummary' }, h(Chevron), t('advanced')),
        // 全局
        h(
          'section',
          { className: 'tx-section' },
          h('div', { className: 'tx-sectionHead' }, h('h3', { className: 'tx-sectionTitle' }, t('globalTitle'))),
          h(
            'div',
            { className: 'tx-row' },
            h('div', { className: 'tx-rowText' },
              h('div', { className: 'tx-rowTitle' }, t('discoveryTitle')),
              h('div', { className: 'tx-rowDesc' }, t('discoveryHint')),
            ),
            h(Switch, {
              checked: draft.discovery,
              disabled: locked,
              label: t('discoveryTitle'),
              onChange: () => updateDraft((current) => ({ ...current, discovery: !current.discovery })),
            }),
          ),
          h(
            'div',
            { className: 'tx-row' },
            h(
              'div',
              { className: 'tx-rowText' },
              h('div', { className: 'tx-rowTitle' }, t('unlistedLabel')),
              h('div', { className: 'tx-rowDesc' }, t('unlistedHint')),
            ),
            h(Segmented, {
              value: draft.unlisted,
              disabled: locked,
              ariaLabel: t('unlistedLabel'),
              options: [
                { value: 'open', label: t('unlistedOpen') },
                { value: 'closed', label: t('unlistedClosed') },
              ],
              onChange: changeUnlisted,
            }),
          ),
        ),

        // 管理工具组
        h(
          'section',
          { className: 'tx-section' },
          h(
            'button',
            {
              type: 'button',
              className: 'tx-disclosure',
              'aria-expanded': manageOpen,
              onClick: () => setManageOpen(!manageOpen),
            },
            h(Chevron, { open: manageOpen }),
            t('manageTitle'),
            h('span', { className: 'tx-sectionMeta' }, `${Object.keys(draft.sources).length}`),
          ),
          manageOpen
            ? h(
                'div',
                { className: 'tx-manage' },
                h('p', { className: 'tx-sectionIntro' }, t('manageHint')),
                Object.keys(draft.sources).length === 0 ? h('p', { className: 'tx-empty' }, t('manageEmpty')) : null,
                Object.keys(draft.sources).map((id) => {
                  const source = draft.sources[id];
                  const info = view.index.groups.find((group) => group.id === id);
                  return h(
                    'div',
                    { key: `src-${id}`, className: 'tx-manageRow' },
                    renameForm !== null && renameForm.id === id
                      ? h(
                          'span',
                          { className: 'tx-rename' },
                          h('input', {
                            className: 'tx-input tx-renameInput',
                            type: 'text',
                            value: renameForm.value,
                            spellCheck: false,
                            disabled: locked,
                            'aria-label': t('manageRename'),
                            onChange: (event) => setRenameForm({ id, value: event.target.value }),
                            onKeyDown: (event) => {
                              if (event.key === 'Enter') commitRename();
                              if (event.key === 'Escape') setRenameForm(null);
                            },
                          }),
                          h(
                            'button',
                            { type: 'button', className: 'tx-btn tx-btnSm tx-btnPrimary', disabled: locked, onClick: commitRename },
                            t('manageRenameConfirm'),
                          ),
                          h(
                            'button',
                            { type: 'button', className: 'tx-btn tx-btnSm', disabled: locked, onClick: () => setRenameForm(null) },
                            t('manageRenameCancel'),
                          ),
                        )
                      : h('code', { className: 'tx-groupId', title: id }, id),
                    h(
                      'label',
                      { className: 'tx-field' },
                      h('span', { className: 'tx-fieldLabel' }, t('manageLabel')),
                      h('input', {
                        className: 'tx-input',
                        type: 'text',
                        value: source.label,
                        spellCheck: false,
                        disabled: locked,
                        placeholder: id,
                        onChange: (event) => changeSource(id, { label: event.target.value }),
                      }),
                    ),
                    h(
                      'label',
                      { className: 'tx-field' },
                      h('span', { className: 'tx-fieldLabel' }, t('manageMatch')),
                      h('input', {
                        className: 'tx-input',
                        type: 'text',
                        value: source.match,
                        spellCheck: false,
                        disabled: locked,
                        placeholder: t('manageMatchHint'),
                        onChange: (event) => changeSource(id, { match: event.target.value }),
                      }),
                    ),
                    h(
                      'span',
                      { className: 'tx-manageFoot' },
                      h('span', { className: 'tx-sectionMeta' }, countText('groupTools', info?.tools.length ?? 0)),
                      h(
                        'button',
                        { type: 'button', className: 'tx-btn tx-btnSm', disabled: locked, onClick: () => setRenameForm({ id, value: id }) },
                        t('manageRename'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tx-btn tx-btnSm tx-btnDanger',
                          disabled: locked,
                          'aria-label': fill(t('manageRemoveLabel'), { label: groupLabel(id, source.label) }),
                          onClick: () => removeSource(id),
                        },
                        t('manageRemove'),
                      ),
                    ),
                  );
                }),
                addForm === null
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tx-btn tx-btnSm tx-btnOutline',
                        disabled: locked,
                        onClick: () => setAddForm({ id: '', label: '', match: '', idTouched: false }),
                      },
                      t('manageAdd'),
                    )
                  : h(
                      'form',
                      {
                        className: 'tx-addForm',
                        onSubmit: (event) => {
                          event.preventDefault();
                          if (addReady) addSource();
                        },
                      },
                      h('div', { className: 'tx-addTitle' }, t('manageAddTitle')),
                      h(
                        'div',
                        { className: 'tx-addGrid' },
                        h(
                          'label',
                          { className: 'tx-field' },
                          h('span', { className: 'tx-fieldLabel' }, t('manageId')),
                          h('input', {
                            className: 'tx-input',
                            type: 'text',
                            value: addForm.id,
                            spellCheck: false,
                            disabled: locked,
                            placeholder: 'my-group',
                            onChange: (event) => editAddForm('id', event.target.value),
                          }),
                        ),
                        h(
                          'label',
                          { className: 'tx-field' },
                          h('span', { className: 'tx-fieldLabel' }, t('manageLabel')),
                          h('input', {
                            className: 'tx-input',
                            type: 'text',
                            value: addForm.label,
                            spellCheck: false,
                            disabled: locked,
                            onChange: (event) => editAddForm('label', event.target.value),
                          }),
                        ),
                        h(
                          'label',
                          { className: 'tx-field' },
                          h('span', { className: 'tx-fieldLabel' }, t('manageMatch')),
                          h('input', {
                            className: 'tx-input',
                            type: 'text',
                            value: addForm.match,
                            spellCheck: false,
                            disabled: locked,
                            placeholder: t('manageMatchHint'),
                            onChange: (event) => editAddForm('match', event.target.value),
                          }),
                        ),
                      ),
                      addHint !== '' ? h('p', { className: 'tx-hint tx-warnInline' }, addHint) : null,
                      h(
                        'div',
                        { className: 'tx-addActions' },
                        h(
                          'button',
                          { type: 'submit', className: 'tx-btn tx-btnSm tx-btnPrimary', disabled: locked || !addReady },
                          t('manageAddConfirm'),
                        ),
                        h(
                          'button',
                          { type: 'button', className: 'tx-btn tx-btnSm', disabled: locked, onClick: () => setAddForm(null) },
                          t('manageCancel'),
                        ),
                      ),
                    ),
              )
            : null,
        ),

        view.inactive.length > 0 ? h('details', { className: 'tx-inactive' },
          h('summary', null, fill(t('inactiveTitle'), { count: view.inactive.length })),
          h('p', { className: 'tx-rowDesc' }, t('inactiveHint')),
          view.inactive.map((item) => h('div', { className: 'tx-inactiveRow', key: JSON.stringify(item) },
            h('span', null, item.roleId, ' · ', item.field === 'groups' ? t('groupsTitle') : t('inactiveTool'),
              ' · ', h('code', null, item.key), ' · ', item.value === 'on' ? t('toolVisible') : t('toolHidden')),
            h('button', { type: 'button', className: 'tx-btn tx-btnSm', disabled: locked,
              onClick: () => removeInactive([item]) }, t('inactiveRemove')),
          )),
          view.inactive.length > 1 ? h('button', { type: 'button', className: 'tx-btn tx-btnSm tx-btnOutline',
            disabled: locked, onClick: () => removeInactive(view.inactive) }, t('inactiveAll')) : null,
        ) : null,

        // 解除现有会话
        h(
          'section',
          { className: 'tx-section tx-sectionLast' },
          liftConfirm
            ? h(
                'div',
                { className: 'tx-row' },
                h('div', { className: 'tx-rowText' }, h('div', { className: 'tx-rowTitle' }, t('liftConfirm'))),
                h(
                  'span',
                  { className: 'tx-rowActions' },
                  h(
                    'button',
                    { type: 'button', className: 'tx-btn tx-btnSm tx-btnDanger', disabled: locked, onClick: () => void liftSessions() },
                    busy === 'lift' ? t('lifting') : t('liftYes'),
                  ),
                  h('button', { type: 'button', className: 'tx-btn tx-btnSm', onClick: () => setLiftConfirm(false) }, t('liftNo')),
                ),
              )
            : h(
                'div',
                { className: 'tx-row' },
                h(
                  'div',
                  { className: 'tx-rowText' },
                  h('div', { className: 'tx-rowTitle' }, t('lift')),
                  h('div', { className: 'tx-rowDesc' }, t('liftDesc')),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tx-btn tx-btnSm',
                    disabled: locked,
                    onClick: () => setLiftConfirm(true),
                  },
                  t('lift'),
                ),
              ),
        ),
        ),
        ),
        ),
      ), header);
    }

    /* ------------------------------------------------------------------ */
    /* 样式（全部走 --dsw-* token，前缀 tx-）                               */
    /* 尺寸来源：DSH dsh-v0.2.2-rc.3，PluginManagerPage.module.css、          */
    /* TaskManagerPage.module.css、ui-primitives/{Button,SegmentedTabs,       */
    /* Switch,Tag}.module.css。Windows 顶栏的留白由 AppFrame 负责。          */
    /* ------------------------------------------------------------------ */

    const CSS = `
.tx-shell{--tx-page-inset:clamp(16px,3.6vw,48px);--tx-content-width:1100px;--tx-accent:var(--dsw-alias-state-business-primary);--tx-tint:color-mix(in srgb,var(--tx-accent) 7%,var(--dsw-alias-bg-base));--tx-border:var(--dsw-alias-border-l2);box-sizing:border-box;position:relative;container:tool-exposure / inline-size;width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:22px}
.tx-topbar{box-sizing:border-box;display:flex;align-items:center;gap:12px;flex:none;width:100%;max-width:calc(var(--tx-content-width) + 2 * var(--tx-page-inset));margin-inline:auto;min-height:40px;padding:10px var(--tx-page-inset) 0}
.tx-back{color:var(--dsw-alias-label-secondary);margin-inline-start:-8px}
.tx-draftHint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tx-feedback {
  position: absolute;
  z-index: 2;
  inset-inline: 16px;
  inset-block-end: max(16px, env(safe-area-inset-bottom));
  display: flex;
  justify-content: center;
  pointer-events: none;
}
.tx-srOnly {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.tx-page{box-sizing:border-box;width:100%;min-width:0;min-height:0;flex:1;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:20px var(--tx-page-inset) 48px;display:flex;flex-direction:column;align-items:center;gap:32px}
.tx-page>*{flex:none;width:100%;max-width:var(--tx-content-width)}
.tx-inactive{box-sizing:border-box;margin-bottom:18px;padding:10px 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.tx-inactive summary{cursor:pointer;font-weight:500}
.tx-inactiveRow{display:flex;align-items:center;justify-content:space-between;gap:12px;overflow-wrap:anywhere;padding:6px 0;border-top:.5px solid var(--dsw-alias-border-l1)}
.tx-inactive>.tx-btn{margin-top:8px}
.tx-workspace{display:grid;grid-template-columns:232px minmax(0,1fr);gap:32px;align-items:start;width:100%;min-width:0}
.tx-rolePanel{position:sticky;top:0;box-sizing:border-box;max-height:calc(100dvh - 168px);overflow:hidden;gap:12px;padding:4px 16px 4px 0;border-inline-end:1px solid var(--tx-border)}
.tx-editor{display:flex;flex-direction:column;gap:32px;min-width:0}
.tx-section.tx-policyCard{box-sizing:border-box;padding:0;gap:12px}
.tx-icon{flex:none;display:block}
.tx-search{box-sizing:border-box;display:flex;flex:none;align-items:center;gap:8px;min-width:0;height:36px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:transparent;color:var(--dsw-alias-label-tertiary);transition:border-color .15s}
.tx-search:focus-within{border-color:var(--dsw-alias-state-business-primary)}
.tx-search>.tx-icon{width:14px;height:14px}
.tx-search input{font:inherit;font-size:14px;line-height:22px;min-width:0;width:100%;height:100%;padding:0;border:0;outline:none;background:transparent;color:var(--dsw-alias-label-primary)}
.tx-search input::placeholder{color:var(--dsw-alias-label-caption)}
.tx-stats{display:flex;flex-wrap:wrap;align-items:center;gap:6px 20px;margin:12px 0}
.tx-stat{display:flex;align-items:baseline;gap:6px;min-width:0}
.tx-statValue{font-size:20px;font-weight:600;line-height:26px;font-variant-numeric:tabular-nums}
.tx-statLabel{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.tx-toolControls{position:sticky;top:-20px;z-index:1;padding:12px 0 6px;background:var(--dsw-alias-bg-base);display:grid;grid-template-columns:minmax(160px,1fr) auto;gap:10px;align-items:center}
.tx-expandActions{position:relative;grid-column:1/-1;display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.tx-matchSummary{display:flex;align-items:center;gap:10px;flex:1 1 8rem;min-width:0;white-space:nowrap}
.tx-matchSummary>.tx-sectionMeta{flex:none}
.tx-filterHelp{min-width:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tx-filterHelp>summary{display:flex;align-items:center;gap:4px;min-height:24px;padding-inline:4px;border-radius:var(--dsw-radius-sm);list-style:none;cursor:pointer}
.tx-filterHelp>summary::-webkit-details-marker{display:none}
.tx-filterHelp>summary:hover{background:var(--dsw-alias-interactive-bg-hover)}
.tx-filterHelp>summary>.tx-icon{width:14px;height:14px}
.tx-filterHint{min-width:0;overflow:hidden;text-overflow:ellipsis}
.tx-filterPopover{position:absolute;z-index:1;inset-inline-start:0;inset-block-start:100%;box-sizing:border-box;max-width:100%;padding:6px 10px;border-radius:var(--dsw-radius-md);white-space:normal;color:var(--dsw-alias-toast-label);background:var(--dsw-alias-toast-bg);box-shadow:var(--dsw-shadow-lv3);pointer-events:none}
.tx-emptyResults{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;min-height:140px;padding:20px;color:var(--dsw-alias-label-tertiary)}
.tx-advanced{border-top:.5px solid var(--dsw-alias-border-l2);padding:0}
.tx-advancedSummary{display:flex;align-items:center;gap:8px;list-style:none;cursor:pointer;padding:20px 0;font-size:14px;font-weight:500}
.tx-advancedSummary::marker{content:''}
.tx-advanced[open]>.tx-advancedSummary{margin-bottom:4px}
.tx-advanced[open]>.tx-advancedSummary .tx-chevron{transform:rotate(90deg)}
.tx-advanced>.tx-section{margin-bottom:18px}
.tx-state{color:var(--dsw-alias-label-tertiary);margin:0;padding:24px 0}
.tx-head{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:start;gap:10px;flex:none;width:100%;max-width:calc(var(--tx-content-width) + 2 * var(--tx-page-inset));margin-inline:auto;padding:20px var(--tx-page-inset) 15px;border-bottom:1px solid var(--tx-border)}
.tx-title>.tx-icon{color:var(--tx-accent);width:23px;height:23px}
.tx-headText{min-width:0;display:flex;flex-direction:column;gap:4px}
.tx-title{display:flex;align-items:center;gap:9px;margin:0;font-size:21px;font-weight:600;line-height:28px}
.tx-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tx-intro[data-state=dirty]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.tx-toolbar{display:flex;align-items:center;gap:6px 10px;flex-wrap:wrap;justify-content:flex-end;min-width:0;white-space:nowrap}
.tx-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:32px;padding:0 12px;border:none;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}
.tx-head .tx-btn>.tx-icon{width:13px;height:13px}
.tx-toolbar .tx-btn[aria-busy=true]>.tx-icon{animation:tx-spin .85s linear infinite}
.tx-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
.tx-btn:disabled{opacity:.4;cursor:not-allowed}
.tx-categoryHead:focus-visible,.tx-btn:focus-visible,.tx-segBtn:focus-visible,.tx-switch:focus-visible,.tx-roleCard:focus-visible,.tx-groupMain:focus-visible,.tx-disclosure:focus-visible,.tx-advancedSummary:focus-visible,.tx-noticeDismiss:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.tx-btnSm{height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm)}
.tx-btnPrimary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.tx-btnOutline{border:.5px solid transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsh-button-outline-color,var(--dsw-alias-border-l3))}
.tx-btnDanger{color:var(--dsw-alias-state-error-primary)}
.tx-notice {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: min(100%, 28rem);
  padding: 8px 12px;
  border-radius: var(--dsw-radius-lg);
  color: var(--dsw-alias-toast-label);
  background: var(--dsw-alias-toast-bg);
  box-shadow: var(--dsw-shadow-lv3);
  font-size: 13px;
  line-height: 20px;
  animation: tx-notice-in 150ms ease-out;
}
.tx-notice>.tx-icon{width:16px;height:16px}
.tx-notice[data-tone=ok]>.tx-icon{color:var(--dsw-alias-state-success-primary)}
.tx-notice[data-tone=error]>.tx-icon{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,currentColor)}
.tx-noticeText{min-width:0;overflow-wrap:anywhere;max-height:min(8rem,30dvh);overflow:auto}
.tx-notice[data-tone=error]>.tx-noticeText{pointer-events:auto}
.tx-noticeDismiss{display:grid;place-items:center;flex:none;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;cursor:pointer;pointer-events:auto}
.tx-noticeDismiss:hover{background:color-mix(in srgb,currentColor 16%,transparent)}
.tx-noticeDismiss>.tx-icon{width:14px;height:14px}
@keyframes tx-notice-in{from{opacity:0;transform:translateY(4px)}}
@keyframes tx-spin{to{transform:rotate(1turn)}}
.tx-hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tx-empty{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}
.tx-warnCard{border-radius:var(--dsw-radius-md);background:var(--dsw-alias-state-warn-tertiary);padding:10px 12px;display:flex;flex-direction:column;gap:4px}
.tx-warnTitle{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));font-size:12px;font-weight:600;line-height:18px}
.tx-warnList{margin:0;padding-left:16px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.tx-section{display:flex;flex-direction:column;gap:10px;min-width:0}
.tx-overview{padding:16px 20px;border-radius:16px;border:1px solid var(--tx-border);background:linear-gradient(115deg,var(--tx-tint),var(--dsw-alias-bg-base) 75%)}
.tx-overview>.tx-row{gap:12px;border-bottom:none;border-top:1px solid var(--tx-border);padding:12px 0 0}
.tx-overview>.tx-row+.tx-row{margin-top:10px}
.tx-overview .tx-roleId{padding:1px 7px;background:var(--dsw-alias-bg-module-platform);border-radius:5px}
.tx-meter{display:block;overflow:hidden;border-radius:6px;height:4px;width:100%;background:var(--dsw-alias-border-l2)}
.tx-meter>span{display:block;height:100%;border-radius:inherit;background:var(--tx-accent)}
.tx-roleCard .tx-meter{margin-top:5px;height:3px}
.tx-roleCard:not([data-active]) .tx-meter>span{background:var(--dsw-alias-label-tertiary)}
.tx-roleCard .tx-roleDesc{display:none}
.tx-roleCard .tx-roleId{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;width:100%}
.tx-stats .tx-meter{height:6px;flex:1 1 80px}
.tx-category{display:flex;flex-direction:column;gap:7px;min-width:0}
.tx-categoryHead{display:flex;align-items:center;gap:7px;appearance:none;cursor:pointer;color:var(--dsw-alias-label-secondary);border:0;background:none;font:inherit;font-size:13px;font-weight:600;padding:2px 0;text-align:start}
.tx-categoryHead:hover{color:var(--dsw-alias-label-primary)}
.tx-categoryCount{min-width:18px;padding:0 3px;border-radius:6px;font-size:11px;line-height:18px;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform);text-align:center}
.tx-categoryBody{border-radius:14px;overflow:hidden;border:1px solid var(--tx-border)}
.tx-categoryBody>.tx-toolGroup+.tx-toolGroup{border-top:1px solid var(--tx-border)}
.tx-toolGroup[data-open=true]>.tx-groupRow{background:var(--tx-tint)}
.tx-sectionLast{padding-top:4px}
.tx-sectionHead{display:flex;align-items:center;gap:8px}
.tx-sectionTitle{margin:0;font-size:14px;font-weight:500;line-height:22px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tx-sectionMeta{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tx-sectionIntro{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tx-detailHead{display:flex;align-items:center;justify-content:space-between;gap:8px}
.tx-roleIdentity{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
.tx-roleIdentity>.tx-sectionTitle{font-size:18px;font-weight:600;line-height:26px}
.tx-roleSummary,.tx-roleDesc{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tx-roleSummary{margin:3px 0 0;color:var(--dsw-alias-label-secondary)}
.tx-roleId{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.tx-detailActions{display:flex;align-items:center;gap:8px;flex:none}
.tx-detailActions>[data-unavailable=true]{visibility:hidden}
.tx-subHead{font-size:14px;font-weight:600;line-height:22px;margin-inline-end:4px}
.tx-roleGrid {
  /* Keep an 8px drag target around a 4px visible thumb. */
  --dsh-scrollbar-width: 8px;
  --dsh-scrollbar-thumb-border: 2px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  min-height: 0;
  overflow: auto;
  padding: 2px;
}
@media (hover: hover) and (pointer: fine) and (forced-colors: none) {
  .tx-roleGrid:not(:hover):not(:has(:focus-visible)) {
    --dsh-scrollbar-thumb: transparent;
  }
}
.tx-roleCard{appearance:none;font:inherit;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:3px;min-width:0;padding:10px 12px;border:1px solid transparent;border-radius:var(--dsw-radius-lg,10px);background:transparent;color:var(--dsw-alias-label-primary)}
.tx-roleCard[data-active=true]{background:var(--tx-tint);border-color:color-mix(in srgb,var(--tx-accent) 22%,transparent)}
.tx-roleCard[data-active=true] .tx-roleName,.tx-stat[data-tone=visible] .tx-statValue{color:var(--tx-accent);font-weight:600}
.tx-roleHead{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.tx-roleName{font-size:14px;font-weight:500;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.tx-roleMeta{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;margin-top:2px}
.tx-tag{display:inline-flex;align-items:center;flex:none;border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:17px;padding:1px 8px;white-space:nowrap}
.tx-tagDanger{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);color:var(--dsw-alias-label-error,var(--dsw-alias-state-error-primary))}
.tx-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:20px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.tx-rowText{min-width:0;display:flex;flex-direction:column;gap:4px}
.tx-rowTitle{font-size:14px;line-height:20px}
.tx-rowDesc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.tx-rowActions{display:flex;align-items:center;gap:8px;flex:none}
.tx-seg{position:relative;display:grid;padding:2px;border:0;border-radius:calc(var(--dsw-radius-md) + 2px);background:var(--dsw-alias-bg-module-platform);flex:none;min-width:0}
.tx-segIndicator{position:absolute;inset:2px auto 2px 2px;box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);transition:transform 180ms ease;pointer-events:none}
.tx-segBtn{appearance:none;position:relative;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;font:inherit;font-size:14px;font-weight:400;line-height:20px;height:30px;padding:0 12px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;transition:color 180ms ease}
.tx-segBtn[data-active=true]{color:var(--dsw-alias-label-primary);font-weight:500}
.tx-segBtn:disabled{opacity:.5;cursor:default}
.tx-groups{display:flex;flex-direction:column;gap:14px;min-width:0}
.tx-toolGroup{min-width:0}
.tx-groupRow{display:flex;align-items:center;gap:12px;padding:0 16px;min-width:0}
.tx-groupIcon{display:grid;place-items:center;flex:none;box-sizing:content-box;width:36px;height:36px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--tx-border);border-radius:var(--dsw-radius-lg);color:var(--dsw-alias-label-secondary)}
.tx-groupIcon>.tx-icon{width:22px;height:22px}
.tx-pluginImage{display:block;object-fit:contain;border-radius:var(--dsw-radius-sm)}
.tx-pluginImage[hidden]{display:none}
.tx-groupIcon>.tx-icon,.tx-groupIcon>.tx-pluginImage{grid-area:1/1}
.tx-groupIcon>.tx-pluginImage{width:82%;height:82%}
.tx-groupIcon:has(>.tx-pluginImage:not([hidden]))>.tx-icon{visibility:hidden}
.tx-toolGroup:is([data-kind=core],[data-kind=official]) .tx-groupIcon{color:var(--tx-accent);background:var(--tx-tint)}
.tx-groupMain{appearance:none;font:inherit;text-align:left;cursor:pointer;display:flex;align-items:center;gap:12px;min-width:0;flex:1;padding:10px 0;background:transparent;border:none;color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-sm)}
.tx-chevron{flex:none;color:var(--dsw-alias-label-tertiary);transition:transform .16s}
.tx-chevron[data-open=true]{transform:rotate(90deg)}
.tx-groupText{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.tx-groupName{font-size:14px;line-height:20px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tx-groupMeta{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tx-groupSource{min-width:0;overflow:hidden;text-overflow:ellipsis}
.tx-groupCount,.tx-dot{flex:none}
.tx-dot{opacity:.6}
.tx-warnInline{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.tx-groupEnd{display:flex;align-items:center;gap:10px;flex:none}
.tx-groupState{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;white-space:nowrap}
.tx-groupState[data-state=partial]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.tx-groupState[data-state=all]{color:var(--tx-accent)}
.tx-toolList{display:flex;flex-direction:column;padding:0 16px 0 66px;border-top:1px solid var(--tx-border);background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 48%,transparent)}
.tx-toolRow{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-top:.5px solid var(--dsw-alias-border-l2)}
.tx-toolRow:first-child{border-top:none}
.tx-toolText{display:flex;flex-direction:column;gap:1px;min-width:0}
.tx-toolName{font-family:var(--ds-font-family-code);font-size:12px;line-height:19px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.tx-toolDesc{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.tx-toolProvider{display:flex;align-items:center;gap:5px;min-width:0}
.tx-toolProvider>.tx-pluginImage{width:14px;height:14px;flex:none;border-radius:3px}
.tx-toolProvider>.tx-toolDesc{display:block;white-space:nowrap;text-overflow:ellipsis}
.tx-toolEmpty{padding:10px 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.tx-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer}
.tx-switch[aria-checked=true]{background:var(--tx-accent)}
.tx-switch[data-mixed=true]{background:var(--dsw-alias-state-warn-primary)}
.tx-switch:disabled{cursor:default;opacity:.5}
.tx-switchThumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}
.tx-switch[aria-checked=false] .tx-switchThumb{background:var(--dsw-alias-switch-thumb)}
.tx-switch[aria-checked=true] .tx-switchThumb{transform:translateX(16px)}
.tx-switch[data-mixed=true] .tx-switchThumb{transform:translateX(8px)}
.tx-disclosure{appearance:none;font:inherit;text-align:left;cursor:pointer;display:inline-flex;align-items:center;gap:6px;padding:0;border:none;background:transparent;color:var(--dsw-alias-label-primary);font-size:14px;font-weight:500;line-height:22px;align-self:flex-start}
.tx-disclosure:hover{color:var(--dsw-alias-brand-primary)}
.tx-disclosure:focus-visible{outline-offset:3px}
.tx-effective{display:grid;grid-template-columns:1fr 1fr;gap:16px;padding:8px 0}
.tx-effectiveCol{display:flex;flex-direction:column;gap:6px;min-width:0}
.tx-effectiveHead{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:18px}
.tx-chips{display:flex;flex-wrap:wrap;gap:4px;margin:0;padding:0;list-style:none}
.tx-chip{border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code);font-size:11px;line-height:18px;padding:0 7px;overflow-wrap:anywhere}
.tx-chipOff{opacity:.6;text-decoration:line-through}
.tx-manage{display:flex;flex-direction:column;gap:16px;padding:0}
.tx-manageRow{display:grid;grid-template-columns:auto minmax(0,1fr) minmax(0,1.4fr) auto;gap:10px;align-items:end;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l1)}
.tx-manageRow:first-of-type{border-top:none;padding-top:0}
.tx-groupId{color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code);font-size:11px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:110px}
.tx-rename{display:flex;align-items:center;gap:4px;min-width:0}
.tx-renameInput{width:110px}
.tx-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.tx-fieldLabel{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.tx-input{box-sizing:border-box;width:100%;min-width:0;height:32px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;outline:none}
.tx-input:focus{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 .5px var(--dsw-alias-state-business-primary)}
.tx-input:disabled{opacity:.6}
.tx-manageFoot{display:flex;align-items:center;gap:8px;justify-content:flex-end}
.tx-addForm{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.tx-addTitle{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px}
.tx-addGrid{display:grid;grid-template-columns:minmax(0,.8fr) minmax(0,1fr) minmax(0,1.4fr);gap:10px}
.tx-addActions{display:flex;gap:8px}
.tx-errorCard{border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg,10px);background:var(--dsw-alias-bg-layer-1);padding:16px;display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.tx-errorTitle{font-size:14px;font-weight:500;line-height:20px;color:var(--dsw-alias-state-error-primary)}
.tx-errorText{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.tx-errorHint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
@container tool-exposure (max-width:820px){
  .tx-workspace{grid-template-columns:minmax(0,1fr);gap:14px}
  .tx-rolePanel.tx-section{position:static;display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;max-height:none;border:0;padding:0}
  .tx-rolePanel .tx-search{height:32px;justify-self:end;max-width:100%}
  .tx-roleGrid{grid-column:1/-1;display:flex;overflow-x:auto;scroll-snap-type:x proximity;padding-bottom:4px}
  .tx-roleGrid .tx-roleCard{flex:0 0 166px;scroll-snap-align:start;padding:7px 10px}
  .tx-roleCard .tx-roleId{display:none}
  .tx-roleCard .tx-meter{margin-top:2px}
  .tx-roleMeta{font-size:11px}
}
html[data-platform=darwin] .tx-head{padding-top:calc(28px + var(--dsh-frame-top-clearance,0px))}
html[data-platform=darwin] .tx-topbar{padding-top:calc(10px + var(--dsh-frame-top-clearance,0px))}
@media (max-width:767px){.tx-shell{--tx-page-inset:20px}}
@container tool-exposure (max-width:760px){
  .tx-head{grid-template-columns:minmax(0,1fr) auto;gap:4px 6px;padding-bottom:10px}
  .tx-headText{display:contents}
  .tx-title{align-self:center}
  .tx-intro{grid-area:2/1/3/-1}
  .tx-head>.tx-back{justify-self:end;margin-inline-end:-7px;padding-inline:7px}
  .tx-toolbar{grid-column:1/-1;gap:4px;margin-top:4px}
  .tx-toolbar .tx-btn{padding-inline:7px}
  .tx-toolbar .tx-btnDanger{margin-inline-end:auto}
}
@container tool-exposure (max-width:390px){
  .tx-head>.tx-back span{display:none}
  .tx-toolbar .tx-btn{padding-inline:5px}
}
@container tool-exposure (max-width:620px){
  .tx-filterHint,.tx-overview .tx-rowText .tx-rowDesc{display:none}
  .tx-overview .tx-row{gap:6px;align-items:center}
  .tx-overview .tx-stats{margin:8px 0;gap:5px 12px}
  .tx-statValue{font-size:17px}
  .tx-overview .tx-roleSummary{margin-top:0}
  .tx-workspace .tx-toolControls{padding-top:0;gap:7px}
  .tx-workspace .tx-segBtn{padding-inline:8px;font-size:13px}
}
@container tool-exposure (max-width:620px){.tx-page{padding-top:12px}.tx-toolControls{position:static}.tx-overview{padding:12px}.tx-expandActions{row-gap:0}.tx-subHead{display:none}.tx-workspace{gap:24px}.tx-roleCard{flex-basis:208px}.tx-roleIdentity{gap:4px 10px}.tx-stats{gap:6px 16px}.tx-toolControls{grid-template-columns:minmax(0,1fr)}.tx-toolControls>.tx-seg{justify-content:stretch}.tx-toolControls .tx-segBtn{flex:1}.tx-row{align-items:flex-start;flex-wrap:wrap;gap:12px}.tx-detailHead{flex-wrap:wrap}.tx-groupEnd{gap:6px}.tx-groupState{display:none}.tx-groupRow{gap:8px}.tx-groupIcon{width:36px;height:36px}.tx-groupIcon>.tx-icon{width:18px;height:18px}.tx-groupMain{gap:12px}.tx-groupMeta{font-size:11px;gap:4px}.tx-toolList{padding-inline:12px}.tx-groupRow{padding-inline:10px}.tx-draftHint{display:none}.tx-effective{grid-template-columns:1fr}.tx-manageRow,.tx-addGrid{grid-template-columns:1fr}.tx-manageFoot{justify-content:flex-start}.tx-rename{flex-wrap:wrap}.tx-chip{max-width:100%;box-sizing:border-box}}
@media (hover:hover){.tx-btn:hover:not(:disabled),.tx-groupRow:hover,.tx-roleCard:hover:not([data-active=true]){background:var(--dsw-alias-interactive-bg-hover)}.tx-btnPrimary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}.tx-segBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}.tx-search:hover:not(:focus-within){border-color:var(--dsw-alias-border-l2)}}
@media (pointer:coarse){.tx-search input,.tx-input{font-size:16px}.tx-btn{min-height:38px}}
@media (prefers-reduced-motion:reduce){.tx-roleCard,.tx-chevron,.tx-switchThumb,.tx-segIndicator,.tx-segBtn{transition:none}.tx-notice,.tx-toolbar .tx-btn[aria-busy=true]>.tx-icon{animation:none}}
`;

    /* ------------------------------------------------------------------ */
    /* 插件入口                                                             */
    /* ------------------------------------------------------------------ */

    function apply(ctx) {
      if (typeof ctx.locale?.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, { en: DICT.en, zh: DICT.zh }), 'tool-exposure: dictionaries');
      }
      let bound = null;
      if (typeof ctx.locale?.bind === 'function') {
        try {
          bound = ctx.locale.bind(NS);
        } catch {
          bound = null;
        }
      }
      translateFn = makeTranslate(bound);
      try { presetTranslateFn = ctx.locale?.bind?.('settings.agentPreset') || null; }
      catch { presetTranslateFn = null; }
      resolvePackageText = (text) => ctx.locale?.resolveText?.(text);

      ctx.effect(() => {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-tool-exposure';
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }, 'tool-exposure: stylesheet');

      const memory = { snapshot: null, pendingSave: null, awaitingSnapshot: null, scheduleRefresh: null };
      const refresh = () => memory.scheduleRefresh?.();
      const subscribe = listener => watchServers(ctx, listener);
      ctx.on?.('connection/reset', refresh);
      // Forwarded events are optional on older and read-only clients. Cordis
      // owns the subscriptions, and only an open panel schedules a request.
      ctx.inject?.(['remote'], (owner) => {
        try {
          owner.remote.$on('plugin-manager/changed', refresh);
          owner.remote.$on('settings/document-updated', (namespace) => {
            if (['agent-preset-registry', 'ui-settings', 'mcp-manager'].includes(namespace)) refresh();
          });
        } catch {
          // Focus and manual scans remain available without forwarded events.
        }
      });
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: () => ({ memory, watchServers: subscribe, onReturn: () => ctx.layout.selectPanel(null) }),
          },
          ToolExposurePage,
        ),
      );
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: PANEL_ID, order: 35, locale: NS, label: () => t('nav'),
      }, ToolExposureIcon));
      ctx.effect(() => {
        const beforeUnload = (event) => {
          if (!memory.snapshot?.dirty) return;
          event.preventDefault();
          event.returnValue = '';
        };
        window.addEventListener?.('beforeunload', beforeUnload);
        return () => window.removeEventListener?.('beforeunload', beforeUnload);
      }, 'tool-exposure: draft navigation');
      ctx.effect(() => () => {
        let layout;
        try { layout = typeof ctx.get === 'function' ? ctx.get('layout') : ctx.layout; }
        catch { return; /* The layout service already disposed. */ }
        if (layout?.panelInfo.getSnapshot().activePanelId === PANEL_ID) layout.selectPanel(null);
      }, 'tool-exposure: leave owned panel');
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply,
    };
  },
});
