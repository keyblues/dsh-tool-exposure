import { ROW_ID, httpError, optionalService } from './services.js';
import { saveDraft, resetConfig, configTarget } from './config.js';
import { buildInventory, buildEffective } from './catalog.js';
import { liftAllRestrictions, describeAgents, forceApply } from './agents.js';

const ROUTE_PREFIX = '/plugins/dsh-tool-exposure';

/** 自定义请求头：区分本插件页面的请求与跨站简单请求。 */
const GUARD_HEADER = 'x-dsh-tool-exposure-plugin';
const MAX_BODY_BYTES = 256 * 1024;

function sendJson(res, status, body) {
  if (res.writableEnded === true || res.headersSent === true) return;
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk?.length ?? 0;
      size += bytes;
      if (size > MAX_BODY_BYTES) {
        fail(httpError(413, '请求体过大'));
        // Keep draining an oversized request so the underlying connection can
        // be reused. The promise is already rejected, so later chunks are
        // ignored without accumulating them in memory.
        try { req.resume?.(); } catch { /* The request may already be closed. */ }
        return;
      }
      // Native IncomingMessage emits Buffers, but a host middleware may call
      // setEncoding() first. Normalize both forms before Buffer.concat().
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(httpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('aborted', () => fail(httpError(400, '请求已中断')));
    req.on('error', (error) => fail(error));
  });
}

// Owner API credentials are read-only. Desktop 0.3 uses a private Peer
// without a DeviceHub binding. Ask DSH to verify just its credential, so an
// unrelated API cookie cannot authenticate a fabricated Desktop cookie.
async function isInteractivePeer(ctx, connection, req, peer) {
  if (!peer?.id || peer.signal?.aborted) return false;
  if (peer.id === connection.browserPeer?.id) return true;
  // Both DSH 0.2 and 0.3 can call this handler. In 0.2 the handler performs
  // admission itself, so the absence of the third argument is not evidence
  // that Desktop authentication is unavailable. The peer has already passed
  // the required owner check above, and the verifier below still binds the
  // Desktop credential to that exact peer.
  try {
    if (await optionalService(ctx, 'deviceHub')?.lookup?.(peer)) return true;
  } catch {
    // Continue with the explicit Desktop credential verifier. A transient
    // DeviceHub failure must never grant write access by itself.
  }
  const { cookie } = req.headers;
  if (typeof cookie !== 'string') return false;
  const desktop = cookie.split(';').map((part) => part.trim())
    .filter((part) => /^dsh-desktop-session\s*=/.test(part));
  if (desktop.length !== 1) return false;
  // The required route has already applied the WebServer source policy.
  try {
    const authentication = optionalService(ctx, 'connection.authentication') ?? connection.authentication;
    const verified = await authentication?.authenticate?.({
      headers: { cookie: desktop[0] },
      socket: req.socket,
    });
    return verified?.peer?.id === peer.id && verified?.peer?.principal?.kind === 'owner';
  } catch {
    // A missing or failing Desktop credential verifier must make the request
    // read-only. It must never turn an authentication failure into a write.
    return false;
  }
}

function createRouteHandler(ctx, config) {
  return async function handle(req, res, admittedPeer) {
    // Node 会把重复的请求头合并成 "1, 1"，按逗号列表判断，避免误拒。
    const guard = req.headers[GUARD_HEADER];
    const guarded = typeof guard === 'string' && guard.split(',').some((part) => part.trim() === '1');
    if (!guarded) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    try {
      const connection = optionalService(ctx, 'connection');
      if (typeof connection?.admit !== 'function') {
        sendJson(res, 503, { ok: false, error: 'DSH authentication is unavailable' });
        return;
      }
      // DSH 0.3 authenticates required routes before dispatch. Earlier hosts
      // delegate that check to the handler.
      const admission = admittedPeer === undefined ? await connection.admit(req) : { peer: admittedPeer };
      if ('rejection' in admission) {
        const status = admission.rejection;
        sendJson(res, status, { ok: false, error: status === 401 ? 'unauthorized' : 'forbidden' });
        return;
      }
      const peer = admission.peer;
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      const interactive = await isInteractivePeer(ctx, connection, req, peer);
      if (req.method === 'POST' && !interactive) {
        sendJson(res, 403, { ok: false, code: 'interactive_required', error: 'Open Tool Exposure in DSH Desktop or a signed-in DSH browser to make changes.' });
        return;
      }

      let url;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid url' });
        return;
      }
      const sub = url.pathname.startsWith(`${ROUTE_PREFIX}/`) ? url.pathname.slice(ROUTE_PREFIX.length) : '';
      if (req.method === 'GET' && sub === '/ping') {
        sendJson(res, 200, { ok: true, rowId: ROW_ID, editable: interactive && Boolean(configTarget(ctx).entry) });
        return;
      }
      if (req.method === 'GET' && sub === '/inventory') {
        const compact = req.headers['x-dsh-tool-exposure-catalog'] === 'refs-v1';
        const inventory = await buildInventory(ctx, config, { compact });
        if (!interactive) {
          inventory.editable = false;
          inventory.readonlyReason = 'interactive_required';
        }
        sendJson(res, 200, inventory);
        return;
      }
      if (req.method === 'GET' && sub === '/effective') {
        sendJson(res, 200, await buildEffective(ctx, config, url.searchParams.get('role')));
        return;
      }
      if (req.method === 'GET' && sub === '/debug/agents') {
        sendJson(res, 200, { ok: true, agents: describeAgents(ctx, config) });
        return;
      }
      if (req.method === 'POST' && sub === '/debug/apply') {
        const results = forceApply(ctx, config);
        sendJson(res, 200, { ok: results.every((result) => result.ok), results });
        return;
      }
      if (req.method === 'POST' && (sub === '/save' || sub === '/reset-config')) {
        const draft = await readJsonBody(req);
        const result = sub === '/reset-config' ? await resetConfig(ctx, draft?.configVersion) : await saveDraft(ctx, draft);
        sendJson(res, result.status, result.body);
        return;
      }
      if (req.method === 'POST' && sub === '/reset') {
        const lifted = liftAllRestrictions(ctx);
        sendJson(res, 200, { ok: true, lifted });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      const status = error && typeof error.status === 'number' ? error.status : 500;
      if (status === 409 && error.code === 'config_conflict') {
        sendJson(res, status, { ok: false, error: error.message, code: error.code });
        return;
      }
      sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

// Cordis creates one child scope for each lifetime of the optional web service.
// Register only from that scope. Re-reading ctx.get() returns a traced proxy,
// whose identity cannot be used to deduplicate routes.
function mountRoutes(ctx, config) {
  ctx.inject(['webServer'], web => {
    web.effect(() => web.webServer.register({
      kind: 'prefix', path: ROUTE_PREFIX, auth: 'required', handler: createRouteHandler(ctx, config),
    }), 'tool-exposure: routes');
  });
}

export { ROUTE_PREFIX, createRouteHandler, mountRoutes };
