/**
 * Smoke suite: the pure layers that decide what gets imported.
 *
 * These run without a DSH host, so they cover the ledger diff rules, the zip
 * reader/writer, the path defaults, and the API client's envelope handling. The
 * integration half — Session writes, the Workspace, the panel — is verified
 * against the running app instead.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';

import {
  capSessions, emptyLedger, isNewerExport, markSynced, normalizeLedger, selectFresh,
  shouldRefreshExport, stampOf,
} from '../src/host/ledger.js';
import {
  buildArchive, copyEntry, findEndOfCentralDirectory, readCentralDirectory, readEntry, readMetadata, ZipError,
} from '../src/host/zip.js';
import { cacheDir, dataDir, expandPath, harnessHome, stateFile, workspacePath } from '../src/host/paths.js';
import { buildFilteredArchive, createSyncEngine } from '../src/host/sync.js';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientHeaders, fetchExportState, requestExport, SyncError } from '../src/host/web.js';

/* ------------------------------------------------------------------ ledger */

const row = (id, updatedAt) => ({ id, title: `t-${id}`, updated_at: updatedAt });

test('selectFresh imports every conversation on a fresh ledger', () => {
  const index = [row('a', '2026-11-19T01:00:00.000Z'), row('b', '2026-11-18T01:00:00.000Z')];
  const result = selectFresh(emptyLedger(), index);
  assert.deepEqual(result.fresh.map((item) => item.id), ['a', 'b']);
  assert.equal(result.known, 0);
  assert.equal(result.invalid, 0);
});

test('selectFresh skips ids the ledger already recorded', () => {
  const ledger = markSynced(emptyLedger(), [row('a', '2026-11-19T01:00:00.000Z')], 100);
  const result = selectFresh(ledger, [row('a', '2026-11-19T01:00:00.000Z'), row('b', '2026-11-18T01:00:00.000Z')]);
  assert.deepEqual(result.fresh.map((item) => item.id), ['b']);
  assert.equal(result.known, 1);
});

test('selectFresh reports a changed conversation but skips it by default', () => {
  const ledger = markSynced(emptyLedger(), [row('a', '2026-11-01T00:00:00.000Z')], 100);
  const result = selectFresh(ledger, [row('a', '2026-11-19T00:00:00.000Z')]);
  assert.deepEqual(result.fresh, []);
  assert.deepEqual(result.changedIds, ['a']);
});

test('selectFresh reimports a changed conversation under the reimport policy', () => {
  const ledger = markSynced(emptyLedger(), [row('a', '2026-11-01T00:00:00.000Z')], 100);
  const result = selectFresh(ledger, [row('a', '2026-11-19T00:00:00.000Z')], { updatedPolicy: 'reimport' });
  assert.deepEqual(result.fresh.map((item) => item.id), ['a']);
});

test('selectFresh counts rows without an id as invalid', () => {
  const result = selectFresh(emptyLedger(), [row('a', '2026-11-19T00:00:00.000Z'), null, {}, { id: '' }]);
  assert.equal(result.fresh.length, 1);
  assert.equal(result.invalid, 3);
});

test('capSessions keeps the newest rows and reports the rest', () => {
  const rows = [row('old', '2026-01-01T00:00:00.000Z'), row('new', '2026-11-19T00:00:00.000Z'), row('mid', '2026-06-01T00:00:00.000Z')];
  const capped = capSessions(rows, 2);
  assert.deepEqual(capped.kept.map((item) => item.id), ['new', 'mid']);
  assert.equal(capped.dropped, 1);
  assert.equal(capSessions(rows, 0).kept.length, 3);
});

test('markSynced stamps updated_at rather than the wall clock', () => {
  const ledger = markSynced(emptyLedger(), [row('a', '2026-11-19T01:00:00.000Z')], 555);
  assert.equal(ledger.conversations.a, Date.parse('2026-11-19T01:00:00.000Z'));
  assert.equal(ledger.exportStamp, 555);
});

test('markSynced never lowers the export stamp', () => {
  const first = markSynced(emptyLedger(), [], 900);
  const second = markSynced(first, [], 100);
  assert.equal(second.exportStamp, 900);
});

test('normalizeLedger degrades a corrupt or foreign ledger to empty', () => {
  assert.deepEqual(normalizeLedger(undefined), emptyLedger());
  assert.deepEqual(normalizeLedger({ version: 99, conversations: { a: 1 } }), emptyLedger());
  assert.deepEqual(normalizeLedger('nope'), emptyLedger());
  const kept = normalizeLedger({ version: 1, exportStamp: 7, conversations: { a: 1, '': 2, b: 'x' } });
  assert.deepEqual(kept, { version: 1, exportStamp: 7, conversations: { a: 1 } });
});

test('stampOf tolerates junk timestamps', () => {
  assert.equal(stampOf('2026-11-19T01:00:00.000Z'), Date.parse('2026-11-19T01:00:00.000Z'));
  assert.equal(stampOf('not a date'), 0);
  assert.equal(stampOf(undefined), 0);
  assert.equal(stampOf(1234), 1234);
});

test('isNewerExport ignores an archive the ledger already consumed', () => {
  const ledger = { ...emptyLedger(), exportStamp: 500 };
  assert.equal(isNewerExport(ledger, 501), true);
  assert.equal(isNewerExport(ledger, 500), false);
  assert.equal(isNewerExport(ledger, 499), false);
  assert.equal(isNewerExport(ledger, 0), false);
});

test('shouldRefreshExport asks for a rebuild near expiry', () => {
  const now = 1_000_000;
  assert.equal(shouldRefreshExport(now + 3600, now, 24), true, 'one hour left');
  assert.equal(shouldRefreshExport(now + 48 * 3600, now, 24), false, 'two days left');
  assert.equal(shouldRefreshExport(now - 1, now, 24), true, 'already expired');
  assert.equal(shouldRefreshExport(0, now, 24), true, 'no expiry stamp at all');
});

/* --------------------------------------------------------------------- zip */

const utf8 = (text) => new TextEncoder().encode(text);
const text = (bytes) => new TextDecoder().decode(bytes);

function sampleArchive() {
  return buildArchive([
    { name: 'manifest.json', data: utf8('{"export_format_version":3}') },
    { name: 'chat_session_index.json', data: utf8('[{"id":"a","updated_at":"2026-11-19T00:00:00.000Z"}]') },
    { name: 'chat_sessions/a.json', data: utf8(JSON.stringify({ id: 'a', title: 'hello', turns: Array.from({ length: 50 }, (_, i) => i) })) },
    { name: 'chat_sessions/a_files/img.png', data: new Uint8Array([1, 2, 3, 4, 5]) },
  ]);
}

test('buildArchive produces a readable archive', () => {
  const bytes = sampleArchive();
  const entries = readCentralDirectory(bytes);
  assert.deepEqual(entries.map((entry) => entry.name), [
    'manifest.json', 'chat_session_index.json', 'chat_sessions/a.json', 'chat_sessions/a_files/img.png',
  ]);
  assert.equal(text(readEntry(bytes, entries[0])), '{"export_format_version":3}');
  assert.deepEqual([...readEntry(bytes, entries[3])], [1, 2, 3, 4, 5]);
});

test('buildArchive writes self-describing local headers', () => {
  const bytes = sampleArchive();
  const entries = readCentralDirectory(bytes);
  for (const entry of entries) {
    const flags = bytes[entry.localOffset + 6] | (bytes[entry.localOffset + 7] << 8);
    assert.equal(flags & 0x8, 0, `${entry.name} must not use a data descriptor`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(view.getUint32(entry.localOffset + 18, true), entry.compressedSize, `${entry.name} compressed size`);
    assert.equal(view.getUint32(entry.localOffset + 22, true), entry.size, `${entry.name} uncompressed size`);
    assert.equal(view.getUint32(entry.localOffset + 14, true), entry.crc32, `${entry.name} crc`);
  }
});

test('copyEntry reproduces a source entry byte-for-byte', () => {
  const source = sampleArchive();
  const meta = readMetadata(source);
  const entry = meta.entries.get('chat_sessions/a.json');
  const rebuilt = buildArchive([
    { name: 'manifest.json', data: utf8('{"export_format_version":3}') },
    { name: 'chat_session_index.json', data: utf8('[]') },
    copyEntry(source, entry),
  ]);
  const back = readMetadata(rebuilt);
  assert.equal(back.index.length, 0);
  const restored = JSON.parse(text(readEntry(rebuilt, back.entries.get('chat_sessions/a.json'))));
  assert.equal(restored.title, 'hello');
  assert.equal(restored.turns.length, 50);
});

test('readMetadata requires both metadata entries', () => {
  assert.throws(() => readMetadata(buildArchive([{ name: 'x.json', data: utf8('{}') }])), ZipError);
  const noIndex = buildArchive([{ name: 'manifest.json', data: utf8('{}') }]);
  assert.throws(() => readMetadata(noIndex), /chat_session_index/);
});

test('findEndOfCentralDirectory rejects a truncated archive', () => {
  assert.throws(() => findEndOfCentralDirectory(new Uint8Array(64)), /truncated/);
});

test('readCentralDirectory rejects an encrypted entry', () => {
  const bytes = buildArchive([{ name: 'a', data: utf8('x') }]);
  // set general-purpose flag bit 0 in both the local header and the central record
  bytes[6] |= 0x1;
  const eocd = findEndOfCentralDirectory(bytes);
  bytes[eocd.cdOffset + 8] |= 0x1;
  assert.throws(() => readCentralDirectory(bytes), /encrypted/);
});

test('buildFilteredArchive keeps only the requested conversations', () => {
  const source = buildArchive([
    { name: 'manifest.json', data: utf8('{"export_format_version":3}') },
    { name: 'chat_session_index.json', data: utf8('[]') },
    { name: 'chat_sessions/a.json', data: utf8('{"id":"a"}') },
    { name: 'chat_sessions/a_files/img.png', data: new Uint8Array([1, 2]) },
    { name: 'chat_sessions/b.json', data: utf8('{"id":"b"}') },
  ]);
  const meta = readMetadata(source);
  const missing = [];
  const filtered = buildFilteredArchive(source, meta, [
    { id: 'a', title: 'A', pinned: false, message_count: 2, updated_at: '2026-01-01T00:00:00.000Z' },
    { id: 'absent' },
  ], missing);
  assert.deepEqual(readCentralDirectory(filtered).map((entry) => entry.name).sort(), [
    'chat_session_index.json', 'chat_sessions/a.json', 'chat_sessions/a_files/img.png', 'manifest.json',
  ]);
  const back = readMetadata(filtered);
  assert.deepEqual(back.index.map((row) => row.id), ['a']);
  assert.deepEqual(missing, ['absent'], 'a conversation without an entry is reported, not included');
  assert.deepEqual([...readEntry(filtered, back.entries.get('chat_sessions/a_files/img.png'))], [1, 2]);
});

/* ------------------------------------------------------------------- paths */

test('expandPath expands only a leading tilde', () => {
  assert.equal(expandPath('~/code/x', '/Users/me'), '/Users/me/code/x');
  assert.equal(expandPath('~', '/Users/me'), '/Users/me');
  assert.equal(expandPath('/abs/path', '/Users/me'), '/abs/path');
  assert.equal(expandPath('relative/path', '/Users/me'), '/Users/me/relative/path');
  assert.equal(expandPath('', '/Users/me'), '');
  assert.equal(expandPath('  ', '/Users/me'), '');
  assert.equal(expandPath('~other/x', '/Users/me'), '/Users/me/~other/x');
});

test('default directories live under the harness home, never in the package', () => {
  const home = harnessHome();
  assert.ok(home.length > 0);
  assert.equal(dataDir({}), `${home}/dsh-webchat-sync`);
  assert.equal(cacheDir({}), `${home}/dsh-webchat-sync/cache`);
  assert.equal(stateFile({}), `${home}/dsh-webchat-sync/state.json`);
  assert.equal(cacheDir({ cacheDir: '/tmp/cache-here' }), '/tmp/cache-here');
  assert.equal(dataDir({ dataDir: '/tmp/data-here' }), '/tmp/data-here');
  assert.equal(cacheDir({ dataDir: '/tmp/data-here' }), '/tmp/data-here/cache');
  assert.ok(workspacePath({}).endsWith('/code/deepseek-chat-sync'), workspacePath({}));
  assert.equal(workspacePath({ workspacePath: '/tmp/ws' }), '/tmp/ws');
});

/* --------------------------------------------------------------------- web */

const withFetch = async (impl, run) => {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await run(); } finally { globalThis.fetch = original; }
};

test('clientHeaders sends the website client metadata', () => {
  const headers = clientHeaders('tok', { locale: 'en_US', timezoneOffsetSeconds: 0, deviceId: 'dev-1' });
  assert.equal(headers.authorization, 'Bearer tok');
  assert.equal(headers['x-client-platform'], 'web');
  assert.equal(headers['x-client-bundle-id'], 'com.deepseek.chat');
  assert.equal(headers['x-client-locale'], 'en_US');
  assert.equal(headers['x-client-timezone-offset'], '0');
  assert.equal(headers['x-device-id'], 'dev-1');
  assert.equal(clientHeaders('tok').authorization, 'Bearer tok');
});

test('fetchExportState decodes a finished task', async () => {
  const body = JSON.stringify({
    code: 0,
    data: { biz_code: 0, biz_data: { status: 'FINISHED', history_download_url: 'https://cdn/x.zip', exported_at: 111, expires_at: 222 } },
  });
  const state = await withFetch(async () => new Response(body, { status: 200 }), () => fetchExportState({ token: 't' }));
  assert.deepEqual(state, { status: 'FINISHED', exportedAt: 111, expiresAt: 222, url: 'https://cdn/x.zip', legacyUrl: null });
});

test('fetchExportState reports a rejected token as unauthorized', async () => {
  const body = JSON.stringify({ code: 40003, msg: 'Authorization Failed (invalid token)', data: null });
  await assert.rejects(
    withFetch(async () => new Response(body, { status: 200 }), () => fetchExportState({ token: 'bad' })),
    (error) => error instanceof SyncError && error.code === 'unauthorized',
  );
});

test('fetchExportState maps a non-2xx status to http', async () => {
  await assert.rejects(
    withFetch(async () => new Response('nope', { status: 500 }), () => fetchExportState({ token: 't' })),
    (error) => error instanceof SyncError && error.code === 'http' && error.status === 500,
  );
});

test('fetchExportState maps a fetch rejection to network', async () => {
  await assert.rejects(
    withFetch(async () => { throw new TypeError('getaddrinfo ENOTFOUND'); }, () => fetchExportState({ token: 't' })),
    (error) => error instanceof SyncError && error.code === 'network',
  );
});

test('requestExport reports the in-progress refusal as not accepted', async () => {
  const body = JSON.stringify({ code: 0, data: { biz_code: 1, biz_msg: 'EXPORT_TASK_IN_PROGRESS_OR_FINISHED', biz_data: null } });
  const result = await withFetch(async () => new Response(body, { status: 200 }), () => requestExport({ token: 't' }));
  assert.deepEqual(result, { accepted: false, bizCode: 1, bizMessage: 'EXPORT_TASK_IN_PROGRESS_OR_FINISHED' });
});

test('requestExport reports an accepted rebuild', async () => {
  const body = JSON.stringify({ code: 0, data: { biz_code: 0, biz_msg: '', biz_data: null } });
  const result = await withFetch(async () => new Response(body, { status: 200 }), () => requestExport({ token: 't' }));
  assert.equal(result.accepted, true);
});

/* ------------------------------------------------------------------ sanity */

test('a deflated entry round-trips through the raw inflater', () => {
  const payload = utf8('x'.repeat(5000));
  const archive = buildArchive([{ name: 'a.txt', data: payload }]);
  const entry = readCentralDirectory(archive)[0];
  assert.equal(entry.method, 8);
  const headerName = archive[26] | (archive[27] << 8);
  const headerExtra = archive[28] | (archive[29] << 8);
  const start = 30 + headerName + headerExtra;
  const inflated = inflateRawSync(archive.subarray(start, start + entry.compressedSize));
  assert.equal(text(new Uint8Array(inflated)), 'x'.repeat(5000));
});
/* ------------------------------------------------------------------ engine */

test('one archive is consumed in batches, and the stamp advances only at the end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wcs-engine-'));
  const stamp = 1_700_000_000;
  const ids = ['a', 'b', 'c'];
  const source = buildArchive([
    { name: 'manifest.json', data: utf8('{"export_format_version":3}') },
    {
      name: 'chat_session_index.json',
      data: utf8(JSON.stringify(ids.map((id, index) => ({
        id, title: `T-${id}`, updated_at: new Date(1_700_000_000_000 - index * 1000).toISOString(),
      })))),
    },
    ...ids.map((id) => ({ name: `chat_sessions/${id}.json`, data: utf8(JSON.stringify({ id })) })),
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('download_export_history')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { biz_code: 0, biz_data: { status: 'FINISHED', history_download_url: 'https://cdn/export.zip', exported_at: stamp, expires_at: stamp + 604800 } },
      }), { status: 200 });
    }
    return new Response(source, { status: 200 });
  };
  const log = { info() {}, warn() {}, error() {} };
  const ctx = {
    get(name) {
      if (name === 'credentials') return { resolve: async () => ({ value: 'token' }) };
      if (name === 'workspaceRegistry') {
        return { create: async (path, title) => ({ id: 'ws-1', path, title, attachSession: async () => {} }) };
      }
      return undefined;
    },
    logger: log,
  };
  const engine = createSyncEngine({
    ctx,
    config: { maxSessions: 2, autoRefresh: false },
    paths: { cacheDir: join(dir, 'cache'), stateFile: join(dir, 'state.json'), workspacePath: join(dir, 'ws') },
    log,
  });
  try {
    const first = await engine.runOnce('manual');
    assert.equal(first.staged, 2, 'only maxSessions conversations are staged first');

    const one = await engine.completeImport({ id: engine.snapshot().pending.id, ok: true, skipped: [] });
    assert.equal(one.stagedNext, 1, 'the same cached archive yields the next batch with no new download');
    assert.equal(engine.snapshot().pending.conversations, 1);

    const two = await engine.completeImport({ id: engine.snapshot().pending.id, ok: true, skipped: [] });
    assert.equal(two.stagedNext, 0, 'nothing is left to stage');

    const ledger = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(Object.keys(ledger.conversations).sort(), ['a', 'b', 'c']);
    assert.equal(ledger.exportStamp, stamp, 'the export counts as consumed only when every row is in');

    const again = await engine.runOnce('manual');
    assert.equal(again.upToDate, true, 'a fully consumed archive is not re-downloaded');
  } finally {
    globalThis.fetch = original;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a staged package is not replaced while it waits for the page', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wcs-pending-'));
  const stamp = 1_700_000_001;
  const source = buildArchive([
    { name: 'manifest.json', data: utf8('{"export_format_version":3}') },
    { name: 'chat_session_index.json', data: utf8(JSON.stringify([{ id: 'a', updated_at: '2026-01-01T00:00:00.000Z' }])) },
    { name: 'chat_sessions/a.json', data: utf8('{"id":"a"}') },
  ]);
  const original = globalThis.fetch;
  let downloads = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('download_export_history')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { biz_code: 0, biz_data: { status: 'FINISHED', history_download_url: 'https://cdn/export.zip', exported_at: stamp, expires_at: stamp + 604800 } },
      }), { status: 200 });
    }
    downloads += 1;
    return new Response(source, { status: 200 });
  };
  const log = { info() {}, warn() {}, error() {} };
  const ctx = {
    get(name) {
      if (name === 'credentials') return { resolve: async () => ({ value: 'token' }) };
      if (name === 'workspaceRegistry') {
        return { create: async (path, title) => ({ id: 'ws-2', path, title, attachSession: async () => {} }) };
      }
      return undefined;
    },
    logger: log,
  };
  const engine = createSyncEngine({
    ctx,
    config: { maxSessions: 200, autoRefresh: false },
    paths: { cacheDir: join(dir, 'cache'), stateFile: join(dir, 'state.json'), workspacePath: join(dir, 'ws') },
    log,
  });
  try {
    await engine.runOnce('manual');
    assert.equal(downloads, 1);
    const second = await engine.runOnce('manual');
    assert.equal(second.alreadyStaged, true, 'a waiting package short-circuits the tick');
    assert.equal(downloads, 1, 'and no second download happens');
  } finally {
    globalThis.fetch = original;
    await rm(dir, { recursive: true, force: true });
  }
});
