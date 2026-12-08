/**
 * The sync engine: one tick = fetch the export state, and when the server has a
 * newer archive, import only the conversations the ledger has not seen.
 *
 * Everything here is host-side. The panel only reads {@link snapshot} through
 * the plugin's HTTP routes and asks for `syncNow()`.
 *
 * A tick is single-flight: a manual trigger during a scheduled run joins the
 * running one instead of starting a second import (the importer rejects a second
 * concurrent import with `busy` anyway, but joining is what the user means).
 */

import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { buildArchive, copyEntry, readMetadata } from './zip.js';
import { capSessions, isNewerExport, markSynced, selectFresh, shouldRefreshExport } from './ledger.js';
import { createStateStore } from './state.js';
import { downloadExport, fetchExportState, requestExport, SyncError } from './web.js';
import { resolveToken } from './token.js';

/** How many archives of each kind stay on disk after a successful tick. */
const CACHE_KEEP = 2;

/** How long a staged archive waits for the page to pick it up before a new tick replaces it. */
const PENDING_TTL_MS = 60 * 60 * 1000;

/** Come back this soon after the website accepted a rebuild request: it takes minutes. */
const REBUILD_RETRY_MS = 3 * 60 * 1000;

/**
 * The importer's conversation entry for one id.
 * @param {string} id - conversation id.
 * @returns {RegExp} matcher over archive entry names.
 */
const entriesFor = (id) => new RegExp(`^chat_sessions/${id}(?:\\.json|_files/)`);

/**
 * Build the archive handed to the importer: the manifest, an index listing only
 * the selected conversations, and their entry files — nothing else.
 *
 * @param {Uint8Array} source - the downloaded export archive.
 * @param {{ entries: Map<string, object> }} meta - {@link readMetadata} result.
 * @param {Array<{ id: string }>} rows - conversations to include, newest first.
 * @param {string[]} [missing] - receives ids whose conversation file is absent.
 * @returns {Uint8Array} the filtered archive.
 */
export function buildFilteredArchive(source, meta, rows, missing = []) {
  const parts = [];
  const manifest = meta.entries.get('manifest.json');
  if (manifest) parts.push(copyEntry(source, manifest));
  const included = [];
  for (const row of rows) {
    const matcher = entriesFor(row.id);
    const names = [...meta.entries.keys()].filter((name) => matcher.test(name));
    if (names.length === 0) { missing.push(row.id); continue; }
    included.push(row);
    for (const name of names) parts.push(copyEntry(source, meta.entries.get(name)));
  }
  const index = included.map((row) => ({
    id: row.id,
    title: row.title ?? '',
    pinned: row.pinned === true,
    message_count: Number(row.message_count) || 0,
    inserted_at: row.inserted_at ?? null,
    updated_at: row.updated_at ?? null,
  }));
  // The index goes second only for readability; the reader locates entries by name.
  parts.splice(manifest ? 1 : 0, 0, {
    name: 'chat_session_index.json',
    data: new TextEncoder().encode(JSON.stringify(index)),
  });
  return buildArchive(parts);
}

/**
 * The Workspace title this plugin wants.
 *
 * Matches the `dsh-better-workspace` fork's pinned account name, so the sidebar
 * section and this plugin's record are the same Workspace rather than two
 * records fighting over one title.
 *
 * @param {{ workspaceTitle?: string }} config - row config.
 * @returns {string} the title to apply.
 */
function resolveTitle(config) {
  const configured = typeof config.workspaceTitle === 'string' ? config.workspaceTitle.trim() : '';
  return configured === '' ? 'DeepSeek Chat' : configured;
}

/**
 * Create the sync engine.
 *
 * @param {{
 *   ctx: object,
 *   config: { intervalHours?: number, maxSessions?: number, updatedPolicy?: string, refreshAfterHours?: number,
 *     autoRefresh?: boolean, workspaceTitle?: string, maxDownloadBytes?: number, maxEntryBytes?: number },
 *   paths: { cacheDir: string, stateFile: string, workspacePath: string },
 *   log: { info(message: string): void, warn(message: string): void, error(message: string, error?: unknown): void },
 * }} options - host context, row config, resolved paths, and a logger.
 * @returns {{ runOnce(reason?: string): Promise<object>, start(): void, stop(): Promise<void>, snapshot(): object }} the engine.
 */
export function createSyncEngine(options) {
  const { ctx, config, paths, log } = options;
  const store = createStateStore({ file: paths.stateFile });
  const status = {
    phase: 'idle',
    running: false,
    lastRunAt: 0,
    lastSuccessAt: 0,
    nextRunAt: 0,
    export: /** @type {{ status: string, exportedAt: number, expiresAt: number } | null} */ (null),
    exportRefresh: '',
    ledgerCount: 0,
    workspacePath: paths.workspacePath,
    lastResult: null,
    error: null,
    relayError: null,
    pending: undefined,
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** Delay the next tick after a requested rebuild, set by the tick itself. */
  let retryDelay;
  /** @type {Promise<unknown> | null} */
  let inflight = null;
  /** @type {AbortController | null} */
  let controller = null;
  let stopped = false;

  /**
   * Pull a host service, naming it in the failure.
   * @param {string} name - service name on the host context.
   * @returns {any} the service.
   */
  function service(name) {
    const found = ctx.get(name);
    if (found === undefined || found === null) {
      throw new SyncError('shape', `this profile does not provide the host service "${name}"`);
    }
    return found;
  }

  /**
   * Ask for the Workspace, creating its directory and record when absent.
   * @returns {Promise<{ id: string, path: string, attachSession(sessionId: string): Promise<void> }>} the Workspace.
   */
  async function ensureWorkspace() {
    const registry = service('workspaceRegistry');
    await mkdir(paths.workspacePath, { recursive: true });
    const title = resolveTitle(config);
    // The registry returns the existing project for a directory that already has
    // one, so this is create-or-get rather than a create that might duplicate.
    const created = await registry.create(paths.workspacePath, title);
    const workspace = typeof created?.attachSession === 'function' ? created : registry.get(created?.id);
    if (!workspace || typeof workspace.attachSession !== 'function') {
      throw new SyncError('shape', `the Workspace at ${paths.workspacePath} is not usable for import`);
    }
    // `create` leaves an existing record's title alone. Keep our own record in
    // step with the configured title so it stays the one the sidebar section
    // names, instead of drifting from a rename made elsewhere.
    if (typeof workspace.title === 'string' && workspace.title !== title) {
      const controller = ctx.get('workspaceController');
      if (controller && typeof controller.rename === 'function') {
        try {
          await controller.rename({ workspaceId: workspace.id, title });
        } catch (error) {
          log.warn(`webchat-sync: could not rename the Workspace to "${title}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return workspace;
  }

  /**
   * Stage a filtered archive for the browser to hand to the official importer.
   *
   * This plugin cannot call the converter itself: `importDeepseekChatExport` is
   * not exported from the import package's root, and a linked plugin cannot even
   * resolve the package. What it CAN do is prepare a small archive and let the
   * page post it to the official upload route as the owner peer, which is the
   * same path the sidebar button uses. The browser half does that and reports
   * the outcome back to {@link completeImport}.
   *
   * @param {Uint8Array} archive - the filtered archive.
   * @param {object[]} rows - conversations it contains.
   * @param {{ id: string, path: string }} workspace - target Workspace.
   * @param {number} exportStamp - `exported_at` of the archive it came from.
   * @param {number} timeoutMs - how long the page has to pick it up.
   * @returns {Promise<object>} the pending record, safe to publish.
   */
  async function stagePending(archive, rows, workspace, exportStamp, timeoutMs, undeliverable = []) {
    const name = `pending-${exportStamp}.zip`;
    await cacheArchive(name, archive, 'pending-');
    const record = {
      id: `${exportStamp}-${archive.byteLength}-${Date.now()}`,
      name,
      exportStamp,
      bytes: archive.byteLength,
      conversations: rows.length,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      createdAt: Date.now(),
      expiresAt: Date.now() + timeoutMs,
      rows,
      // Index rows whose conversation file is missing from the archive. They are
      // recorded as seen when the batch completes, otherwise every later batch
      // would select them again and stage a package containing nothing new.
      undeliverable,
    };
    status.pending = record;
    return record;
  }

  /**
   * Record the outcome the page reports for a staged import.
   * @param {{ id: string, ok: boolean, skipped?: string[], message?: string }} report - page report.
   * @returns {Promise<{ stale?: true, kept?: true, imported?: number, failed?: number, ledgerCount?: number }>} what changed.
   */
  async function completeImport(report) {
    const pending = status.pending;
    if (!pending || pending.id !== report.id) return { stale: true };
    if (!report.ok) {
      status.error = { code: 'import-failed', message: report.message || 'the official importer rejected the archive', at: Date.now() };
      return { kept: true };
    }
    status.relayError = null;
    const failed = new Set((Array.isArray(report.skipped) ? report.skipped : []).map(String));
    const ledger = await store.load();
    const synced = [
      ...pending.rows.filter((row) => !failed.has(row.id)),
      ...(Array.isArray(pending.undeliverable) ? pending.undeliverable : []),
    ];
    // Keep the previous export stamp for now: this archive may still hold
    // conversations this run has not seen. It advances only once nothing is left.
    const provisional = markSynced(ledger, synced, ledger.exportStamp);
    await store.save(provisional);
    status.pending = undefined;
    status.ledgerCount = Object.keys(provisional.conversations).length;
    status.lastSuccessAt = Date.now();
    status.lastResult = {
      imported: pending.rows.length - failed.size,
      failed: failed.size,
      workspace: pending.workspacePath,
      at: status.lastSuccessAt,
      reason: 'page',
    };
    let stagedNext = null;
    try {
      stagedNext = await stageNextFromCache(pending.exportStamp);
    } catch (error) {
      log.warn(`webchat-sync: could not stage the next batch: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (stagedNext === null) await store.save(markSynced(provisional, [], pending.exportStamp));
    return {
      imported: status.lastResult.imported,
      failed: failed.size,
      ledgerCount: status.ledgerCount,
      stagedNext: stagedNext ? stagedNext.conversations : 0,
    };
  }

  /**
   * Stage the next batch from the archive already on disk.
   *
   * One export usually holds more conversations than `maxSessions`, and waiting
   * for the website to rebuild the archive (about weekly) just to import the
   * next 200 is the difference between "catch up in one run" and "catch up in
   * two months". The downloaded archive stays cached, so the next batch is a
   * cheap re-read plus a filtered rebuild — no network.
   *
   * @param {number} exportStamp - `exported_at` of the cached archive.
   * @returns {Promise<object | null>} the staged record, or null when the archive is exhausted.
   */
  async function stageNextFromCache(exportStamp) {
    const file = join(paths.cacheDir, `export-${exportStamp}.zip`);
    let bytes;
    try {
      bytes = new Uint8Array(await readFile(file));
    } catch {
      return null;
    }
    const ledger = await store.load();
    const meta = readMetadata(bytes);
    const selection = selectFresh(ledger, meta.index, {
      updatedPolicy: config.updatedPolicy === 'reimport' ? 'reimport' : 'skip',
    });
    const capped = capSessions(selection.fresh, config.maxSessions ?? 200);
    if (capped.kept.length === 0) return null;
    const missing = [];
    const filtered = buildFilteredArchive(bytes, meta, capped.kept, missing);
    const importable = capped.kept.filter((row) => !missing.includes(row.id));
    const undeliverable = capped.kept.filter((row) => missing.includes(row.id));
    if (importable.length === 0) return null;
    const workspace = await ensureWorkspace();
    return await stagePending(filtered, importable, workspace, exportStamp, PENDING_TTL_MS, undeliverable);
  }

  /**
   * Record a failure the page hit while handing the archive to the importer.
   * @param {string} message - what the page reported.
   * @returns {void}
   */
  function reportRelayFailure(message) {
    status.relayError = { message: String(message ?? ''), at: Date.now() };
    log.warn(`webchat-sync: the page could not import the staged archive: ${status.relayError.message}`);
  }

  /**
   * Read the staged archive's bytes.
   * @returns {Promise<{ path: string, bytes: number } | null>} file location, or null when nothing is staged.
   */
  async function pendingArchive() {
    const pending = status.pending;
    if (!pending) return null;
    return { path: join(paths.cacheDir, pending.name), bytes: pending.bytes };
  }

  /**
   * Drop all but the newest {@link CACHE_KEEP} files carrying a prefix.
   * @param {string} prefix - file name prefix, e.g. `export-`.
   * @returns {Promise<void>} resolves after pruning; failures are logged, not thrown.
   */
  async function pruneCache(prefix) {
    try {
      const names = (await readdir(paths.cacheDir)).filter((name) => name.startsWith(prefix)).sort();
      for (const name of names.slice(0, Math.max(0, names.length - CACHE_KEEP))) {
        await rm(join(paths.cacheDir, name), { force: true });
      }
    } catch (error) {
      log.warn(`webchat-sync: cache pruning failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Write one archive into the cache and prune older siblings.
   * @param {string} name - file name.
   * @param {Uint8Array} bytes - archive bytes.
   * @param {string} prefix - pruning prefix.
   * @returns {Promise<void>} resolves once written.
   */
  async function cacheArchive(name, bytes, prefix) {
    try {
      await mkdir(paths.cacheDir, { recursive: true });
      await writeFile(join(paths.cacheDir, name), bytes);
      await pruneCache(prefix);
    } catch (error) {
      log.warn(`webchat-sync: could not cache ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * One tick, without scheduling or single-flight bookkeeping.
   * @param {AbortSignal} signal - cancelled by {@link stop}.
   * @returns {Promise<object>} a summary of what the tick did.
   */
  async function performTick(signal) {
    if (status.pending && Date.now() > status.pending.expiresAt) {
      log.warn('webchat-sync: the staged archive expired before a page imported it; staging again');
      status.pending = undefined;
    }
    if (status.pending) {
      // A package is already waiting for the page. Re-staging would replace it
      // with identical content and, before the cache check below, cost a fresh
      // 58 MB download for nothing.
      return { alreadyStaged: true, imported: 0, pendingConversations: status.pending.conversations };
    }
    const credentials = service('credentials');
    const token = await resolveToken(credentials);
    const state = await fetchExportState({ token, signal });
    status.export = { status: state.status, exportedAt: state.exportedAt, expiresAt: state.expiresAt };
    const ledger = await store.load();
    status.ledgerCount = Object.keys(ledger.conversations).length;

    if (!isNewerExport(ledger, state.exportedAt)) {
      // The server archive may be the one already downloaded, while the cached
      // copy still holds conversations this run has not imported — a batch cap,
      // a lost page, or a restart. Staging from the cache is the only way those
      // ever get in before the next rebuild, so it runs before the refresh check.
      let stagedFromCache = null;
      try {
        stagedFromCache = await stageNextFromCache(state.exportedAt);
      } catch (error) {
        log.warn(`webchat-sync: could not stage from the cached archive: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (stagedFromCache !== null) {
        return { upToDate: false, staged: stagedFromCache.conversations, stagedFromCache: true, imported: 0 };
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      let refreshRequested = false;
      if (config.autoRefresh !== false && shouldRefreshExport(state.expiresAt, nowSeconds, config.refreshAfterHours ?? 24)) {
        const asked = await requestExport({ token, signal });
        refreshRequested = asked.accepted;
        status.exportRefresh = asked.accepted ? 'requested' : asked.bizMessage || `biz ${asked.bizCode}`;
        log.info(`webchat-sync: export rebuild ${asked.accepted ? 'requested' : `deferred (${status.exportRefresh})`}`);
      }
      // A rebuild takes minutes, so the caller schedules a short retry instead of
      // waiting a whole interval — otherwise this tick looks like a no-op.
      return { upToDate: true, imported: 0, refreshRequested };
    }

    if (!state.url) throw new SyncError('export-failed', 'the server reports a finished export without a download link');
    const source = await downloadExport(state.url, { signal, maxBytes: config.maxDownloadBytes ?? 512 * 1024 * 1024 });
    await cacheArchive(`export-${state.exportedAt}.zip`, source, 'export-');

    const meta = readMetadata(source);
    const declared = meta.manifest && typeof meta.manifest === 'object' ? meta.manifest.export_format_version : undefined;
    if (declared !== undefined && declared !== 3) {
      throw new SyncError('shape', `the export declares format version ${String(declared)}; this plugin was built for 3`);
    }

    const selection = selectFresh(ledger, meta.index, {
      updatedPolicy: config.updatedPolicy === 'reimport' ? 'reimport' : 'skip',
    });
    const capped = capSessions(selection.fresh, config.maxSessions ?? 200);
    if (capped.kept.length === 0) {
      await store.save(markSynced(ledger, [], state.exportedAt));
      return {
        upToDate: false,
        imported: 0,
        fresh: 0,
        known: selection.known,
        changed: selection.changedIds.length,
        invalid: selection.invalid,
        archiveBytes: source.byteLength,
      };
    }

    const missing = [];
    const filtered = buildFilteredArchive(source, meta, capped.kept, missing);
    await cacheArchive(`filtered-${state.exportedAt}.zip`, filtered, 'filtered-');
    const importable = capped.kept.filter((row) => !missing.includes(row.id));

    const workspace = await ensureWorkspace();
    const undeliverable = capped.kept.filter((row) => missing.includes(row.id));
    const pending = await stagePending(filtered, importable, workspace, state.exportedAt, PENDING_TTL_MS, undeliverable);
    log.info(`webchat-sync: staged ${importable.length} conversation(s) for the page to import (${pending.id})`);

    return {
      upToDate: false,
      staged: importable.length,
      pendingId: pending.id,
      fresh: capped.kept.length,
      dropped: capped.dropped,
      missing: missing.length,
      known: selection.known,
      changed: selection.changedIds.length,
      invalid: selection.invalid,
      workspace: workspace.path,
      archiveBytes: source.byteLength,
      filteredBytes: filtered.byteLength,
    };
  }

  /**
   * Run one tick, joining the tick already in flight when there is one.
   * @param {'manual' | 'schedule' | 'startup'} reason - why the tick runs, for the log.
   * @returns {Promise<object>} the summary, or the in-flight result's summary.
   */
  function runOnce(reason = 'manual') {
    if (inflight !== null) return inflight;
    controller = new AbortController();
    status.running = true;
    status.phase = 'syncing';
    status.error = null;
    status.lastRunAt = Date.now();
    inflight = (async () => {
      try {
        const summary = await performTick(controller.signal);
        status.phase = 'idle';
        status.lastSuccessAt = Date.now();
        status.lastResult = { ...summary, at: status.lastSuccessAt, reason };
        if (summary.imported > 0) {
          log.info(`webchat-sync: imported ${summary.imported} conversation(s) into ${summary.workspace ?? paths.workspacePath}`);
        }
        return summary;
      } catch (error) {
        if (error && error.name === 'AbortError') {
          status.phase = 'idle';
          return { aborted: true };
        }
        const code = error instanceof SyncError ? error.code : 'internal';
        const message = error instanceof Error ? error.message : String(error);
        status.phase = 'error';
        status.error = { code, message, at: Date.now() };
        log.warn(`webchat-sync: tick failed (${code}): ${message}`);
        throw error;
      } finally {
        status.running = false;
        inflight = null;
        controller = null;
      }
    })();
    return inflight;
  }

  /**
   * Schedule the next tick.
   * @param {number} delayMs - milliseconds to wait; kept inside [1s, 24h].
   * @returns {void}
   */
  function schedule(delayMs) {
    if (stopped) return;
    const intervalMs = Math.min(Math.max(60_000, (config.intervalHours ?? 6) * 3_600_000), 86_400_000);
    const wait = Number.isFinite(delayMs) ? Math.max(1_000, delayMs) : intervalMs;
    status.nextRunAt = Date.now() + wait;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void runOnce('schedule')
        .then((summary) => { retryDelay = summary && summary.refreshRequested ? REBUILD_RETRY_MS : undefined; })
        .catch(() => { retryDelay = undefined; })
        .finally(() => { schedule(retryDelay); });
    }, wait);
    if (typeof timer.unref === 'function') timer.unref();
  }

  /**
   * Start the loop; the first tick is delayed so plugin activation stays fast.
   * @returns {void}
   */
  function start() {
    stopped = false;
    // Create the Workspace and align its title immediately, so the sidebar entry
    // is correct before the first import rather than after it.
    void ensureWorkspace().catch((error) => {
      log.warn(`webchat-sync: could not prepare the Workspace: ${error instanceof Error ? error.message : String(error)}`);
    });
    schedule(8_000);
  }

  /**
   * Stop the loop and cancel a running tick.
   * @returns {Promise<void>} resolves once the running tick settles.
   */
  async function stop() {
    stopped = true;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    controller?.abort();
    try { await inflight; } catch { /* the tick's failure is already recorded */ }
  }

  /**
   * The JSON-safe state the panel reads.
   * @returns {object} a snapshot; callers must not mutate it.
   */
  function snapshot() {
    return {
      phase: status.phase,
      running: status.running,
      lastRunAt: status.lastRunAt,
      lastSuccessAt: status.lastSuccessAt,
      nextRunAt: status.nextRunAt,
      export: status.export,
      exportRefresh: status.exportRefresh,
      ledgerCount: status.ledgerCount,
      workspacePath: status.workspacePath,
      lastResult: status.lastResult,
      relayError: status.relayError,
      pending: status.pending
        ? {
          id: status.pending.id,
          bytes: status.pending.bytes,
          conversations: status.pending.conversations,
          workspaceId: status.pending.workspaceId,
          workspacePath: status.pending.workspacePath,
          createdAt: status.pending.createdAt,
          expiresAt: status.pending.expiresAt,
        }
        : null,
      error: status.error,
      config: {
        intervalHours: config.intervalHours ?? 6,
        maxSessions: config.maxSessions ?? 200,
        updatedPolicy: config.updatedPolicy === 'reimport' ? 'reimport' : 'skip',
        refreshAfterHours: config.refreshAfterHours ?? 24,
        autoRefresh: config.autoRefresh !== false,
      },
    };
  }

  return { runOnce, start, stop, snapshot, completeImport, pendingArchive, reportRelayFailure };
}