/**
 * dsh-webchat-sync — host half.
 *
 * Keeps a DSH Workspace in step with the chat.deepseek.com account: on a timer
 * it asks the website's export endpoint whether a newer archive exists, and when
 * one does it imports only the conversations the ledger has not seen, through
 * the official export converter shipped by `@deepseek-ai/dsh-deepseek-chat-import`.
 *
 * The browser half (client.js) renders the panel and talks to this half through
 * three HTTP routes registered on the host webserver. That bridge is deliberate:
 * it needs no code-generated Remote pair, and the Desktop app carries page
 * `fetch` over its IPC bridge, so the same route works in the browser and in
 * Electron.
 *
 * Nothing is written inside this package. Runtime state lives under
 * `<harness home>/dsh-webchat-sync/`; see `src/host/paths.js`.
 */

import { cacheDir, stateFile, workspacePath } from './src/host/paths.js';
import { createSyncEngine } from './src/host/sync.js';

export const name = 'dsh-webchat-sync';

/**
 * The host webserver is a hard requirement: without it the panel has no way to
 * reach this half. Everything else is read with `ctx.get` so a profile missing
 * an optional service still mounts the plugin and reports the reason in the
 * panel instead of vanishing from the row list.
 */
export const inject = ['webServer'];

/** Route prefix the browser half calls. */
const API_PREFIX = '/plugins/dsh-webchat-sync/api';

/** Header a mutating request must carry, so a cross-site form post cannot trigger a sync. */
const CSRF_HEADER = 'x-dsh-webchat-sync';

/**
 * `@deepseek-ai/schemastery` is a peer. Importing it statically makes the whole
 * row disappear on a profile that does not hoist it — the Loader logs one line
 * and mounts nothing, so the plugin is silently absent. Deferred here, the row
 * still mounts and only the settings schema is missing.
 *
 * @returns {Promise<any | null>} the `Schema` factory, or null when unresolvable.
 */
async function loadSchema() {
  try {
    const module = await import('@deepseek-ai/schemastery');
    return module?.default ?? module ?? null;
  } catch {
    return null;
  }
}

const Schema = await loadSchema();

export const Config = Schema === null
  ? undefined
  : Schema.object({
    intervalHours: Schema.number().min(0.25).max(24).default(6)
      .description('Hours between sync attempts. The panel can still trigger one by hand.'),
    maxSessions: Schema.natural().min(1).default(200)
      .description('Most conversations one sync imports. Later runs continue with the next newest.'),
    updatedPolicy: Schema.union(['skip', 'reimport']).default('skip')
      .description('What to do when a conversation already imported changed on the website: skip it, or import the newer copy.'),
    refreshAfterHours: Schema.number().min(1).default(24)
      .description('Ask the website to rebuild the archive once its download link has less than this left.'),
    autoRefresh: Schema.boolean().default(true)
      .description('Allow asking the website to rebuild an expiring archive. Turn off to import only archives exported by hand.'),
    workspacePath: Schema.string().default('')
      .description('Workspace directory receiving imported Sessions. Empty means ~/code/deepseek-chat.'),
    workspaceTitle: Schema.string().default('DeepSeek Chat')
      .description('Title given to that Workspace. Kept distinct from the other DeepSeek workspaces on the machine.'),
    dataDir: Schema.string().default('')
      .description('Directory holding the ledger and the archive cache. Empty means <harness home>/dsh-webchat-sync.'),
    cacheDir: Schema.string().default('')
      .description('Directory for downloaded and filtered archives. Empty means the cache inside dataDir.'),
    maxDownloadBytes: Schema.natural().min(1).default(512 * 1024 * 1024)
      .description('Refuse an archive larger than this many bytes.'),
    maxEntryBytes: Schema.natural().min(1).default(256 * 1024 * 1024)
      .description('Largest declared uncompressed size of one archive entry the importer will decompress.'),
  }).description('Scheduled import of chat.deepseek.com conversations into a Workspace.');

/**
 * Host entry.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host plugin context.
 * @param {object} config - validated row config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const rows = config && typeof config === 'object' ? config : {};
  const paths = {
    cacheDir: cacheDir(rows),
    stateFile: stateFile(rows),
    workspacePath: workspacePath(rows),
  };
  const engine = createSyncEngine({ ctx, config: rows, paths, log: ctx.logger });

  /**
   * Send a JSON body.
   * @param {import('node:http').ServerResponse} res - response.
   * @param {number} status - HTTP status.
   * @param {unknown} body - JSON-serialisable payload.
   * @returns {void}
   */
  const send = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };

  /**
   * Read a small JSON request body.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {number} [limit] - largest body accepted, in bytes.
   * @returns {Promise<unknown>} the parsed body.
   */
  const readJsonBody = async (req, limit = 256 * 1024) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new Error(`request body exceeds ${limit} bytes`);
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text === '' ? {} : JSON.parse(text);
  };

  /**
   * Dispatch one request under the API prefix.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   * @returns {Promise<void>} resolves once the response is written.
   */
  const route = async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.slice(API_PREFIX.length);
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (method === 'GET' && path === '/pending/archive') {
        const staged = await engine.pendingArchive();
        if (staged === null) return send(res, 404, { ok: false, error: { code: 'no-pending', message: 'nothing is staged' } });
        const { createReadStream } = await import('node:fs');
        res.writeHead(200, { 'content-type': 'application/zip', 'cache-control': 'no-store' });
        await new Promise((resolve, reject) => {
          const stream = createReadStream(staged.path);
          stream.on('error', reject);
          stream.on('end', resolve);
          res.on('close', resolve);
          stream.pipe(res);
        });
        return undefined;
      }
      if (method === 'GET' && (path === '/status' || path === '' || path === '/')) {
        return send(res, 200, { ok: true, ...engine.snapshot(), paths });
      }
      if (method === 'POST') {
        if (req.headers[CSRF_HEADER] === undefined) {
          return send(res, 403, { ok: false, error: { code: 'csrf', message: `missing ${CSRF_HEADER} header` } });
        }
        if (path === '/sync') {
          try {
            const summary = await engine.runOnce('manual');
            return send(res, 200, { ok: true, summary, status: engine.snapshot() });
          } catch (error) {
            const code = error && typeof error.code === 'string' ? error.code : 'internal';
            const message = error instanceof Error ? error.message : String(error);
            return send(res, 200, { ok: false, error: { code, message }, status: engine.snapshot() });
          }
        }
        if (path === '/complete') {
          const body = await readJsonBody(req);
          const report = body && typeof body === 'object' ? body : {};
          if (typeof report.id !== 'string') {
            return send(res, 400, { ok: false, error: { code: 'bad-request', message: 'id is required' } });
          }
          const applied = await engine.completeImport({
            id: report.id,
            ok: report.ok === true,
            skipped: Array.isArray(report.skipped) ? report.skipped : [],
            message: typeof report.message === 'string' ? report.message : '',
          });
          return send(res, 200, { ok: true, applied, status: engine.snapshot() });
        }
        if (path === '/relay-error') {
          const body = await readJsonBody(req);
          engine.reportRelayFailure(body && typeof body.message === 'string' ? body.message : 'unknown');
          return send(res, 200, { ok: true });
        }
        return send(res, 404, { ok: false, error: { code: 'not-found', message: `no route ${path}` } });
      }
      return send(res, 405, { ok: false, error: { code: 'method', message: `${method} is not allowed here` } });
    } catch (error) {
      ctx.logger.error('webchat-sync: route failed', error);
      return send(res, 500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } });
    }
  };

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: route }),
    'webchat-sync: api routes',
  );

  const timer = { current: undefined };
  ctx.effect(() => {
    timer.current = setTimeout(() => { engine.start(); }, 0);
    return () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      void engine.stop();
    };
  }, 'webchat-sync: scheduler');

  ctx.logger.info(`webchat-sync: ready — workspace ${paths.workspacePath}, state ${paths.stateFile}`);
}