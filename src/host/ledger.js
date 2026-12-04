/**
 * The sync ledger and its diff against an export index.
 *
 * An export index is an array of `{ id, title, pinned, message_count,
 * inserted_at, updated_at }`, newest-updated first, listing every conversation
 * the account holds. The ledger records which conversation ids were already
 * imported and the `updated_at` seen at that moment.
 *
 * The official importer does not deduplicate: importing the same export twice
 * writes every conversation twice. This module is the whole defence — it decides
 * which conversations are worth importing, and the archive handed to the
 * importer contains only those.
 *
 * Pure functions over plain JSON: no clock, no I/O, so the diff rules are
 * testable without an archive or a session store.
 */

/** Current ledger shape version; bump when the fields below change meaning. */
const LEDGER_VERSION = 1;

/**
 * A conversation row from the export index.
 * @typedef {{ id: string, title?: string, updated_at?: string, inserted_at?: string }} IndexRow
 */

/**
 * An empty ledger for a fresh install.
 * @returns {{ version: number, exportStamp: number, conversations: Record<string, number> }} the ledger.
 */
export function emptyLedger() {
  return { version: LEDGER_VERSION, exportStamp: 0, conversations: {} };
}

/**
 * Convert an index timestamp to epoch milliseconds.
 *
 * The index uses ISO-8601 strings (`2026-11-19T01:01:33.616Z`); anything
 * unparseable sorts below every real timestamp so a malformed row is still
 * importable rather than silently dropped.
 *
 * @param {unknown} value - timestamp from the index.
 * @returns {number} epoch milliseconds, or 0.
 */
export function stampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value === '') return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Validate and normalise a stored ledger.
 *
 * A corrupt or older ledger degrades to an empty one rather than throwing: a
 * full re-sync is recoverable, a crashed sync loop is not.
 *
 * @param {unknown} raw - whatever the store held.
 * @returns {{ version: number, exportStamp: number, conversations: Record<string, number> }} a usable ledger.
 */
export function normalizeLedger(raw) {
  const ledger = emptyLedger();
  if (!raw || typeof raw !== 'object') return ledger;
  const source = /** @type {Record<string, unknown>} */ (raw);
  if (source.version !== LEDGER_VERSION) return ledger;
  if (typeof source.exportStamp === 'number' && Number.isFinite(source.exportStamp)) ledger.exportStamp = source.exportStamp;
  const conversations = source.conversations;
  if (conversations && typeof conversations === 'object') {
    for (const [id, stamp] of Object.entries(conversations)) {
      if (typeof id !== 'string' || id === '') continue;
      if (typeof stamp !== 'number' || !Number.isFinite(stamp)) continue;
      ledger.conversations[id] = stamp;
    }
  }
  return ledger;
}

/**
 * Decide which conversations in an index are new to this ledger.
 *
 * A conversation is fresh when the ledger has never seen its id. When
 * `updatedPolicy` is `reimport`, a known id whose `updated_at` moved past the
 * recorded stamp is fresh again (the website conversation was edited, so the
 * archive copy is stale); the default `skip` leaves it alone.
 *
 * Rows without a usable id are counted as `invalid` and never imported.
 *
 * @param {{ conversations: Record<string, number> }} ledger - current ledger.
 * @param {unknown} index - decoded `chat_session_index.json`.
 * @param {{ updatedPolicy?: 'skip' | 'reimport' }} [options] - policy for changed conversations.
 * @returns {{ fresh: IndexRow[], known: number, invalid: number, changedIds: string[] }} the selection and its counts.
 */
export function selectFresh(ledger, index, options = {}) {
  const updatedPolicy = options.updatedPolicy === 'reimport' ? 'reimport' : 'skip';
  const rows = Array.isArray(index) ? index : [];
  const fresh = [];
  const changedIds = [];
  let known = 0;
  let invalid = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') { invalid += 1; continue; }
    const candidate = /** @type {IndexRow} */ (row);
    if (typeof candidate.id !== 'string' || candidate.id === '') { invalid += 1; continue; }
    const recorded = ledger.conversations[candidate.id];
    if (recorded === undefined) { fresh.push(candidate); continue; }
    const current = stampOf(candidate.updated_at);
    if (current > recorded) {
      changedIds.push(candidate.id);
      if (updatedPolicy === 'reimport') fresh.push(candidate);
      continue;
    }
    known += 1;
  }
  return { fresh, known, invalid, changedIds };
}

/**
 * Sort fresh rows newest-updated first and apply the session ceiling.
 *
 * The importer also ranks by `updated_at`, so this keeps the two consistent:
 * when an export holds more new conversations than the ceiling, the ones kept
 * are the ones the importer would have chosen.
 *
 * @param {IndexRow[]} rows - rows from {@link selectFresh}.
 * @param {number} max - maximum rows to keep; a non-positive value keeps all.
 * @returns {{ kept: IndexRow[], dropped: number }} the selection and how many rows were left out.
 */
export function capSessions(rows, max) {
  const sorted = [...rows].sort((left, right) => stampOf(right.updated_at) - stampOf(left.updated_at));
  if (!Number.isFinite(max) || max <= 0 || sorted.length <= max) return { kept: sorted, dropped: 0 };
  return { kept: sorted.slice(0, max), dropped: sorted.length - max };
}

/**
 * Record imported conversations in the ledger.
 *
 * The stamp stored is the row's `updated_at`, not the wall clock, so a later
 * export that still lists the same version of that conversation stays skipped.
 *
 * @param {{ version: number, exportStamp: number, conversations: Record<string, number> }} ledger - ledger to extend.
 * @param {IndexRow[]} rows - conversations that were imported successfully.
 * @param {number} exportStamp - `exported_at` of the archive they came from (epoch seconds).
 * @returns {{ version: number, exportStamp: number, conversations: Record<string, number> }} a new ledger.
 */
export function markSynced(ledger, rows, exportStamp) {
  const conversations = { ...ledger.conversations };
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.id === '') continue;
    conversations[row.id] = stampOf(row.updated_at);
  }
  return {
    version: LEDGER_VERSION,
    exportStamp: Math.max(ledger.exportStamp || 0, Number(exportStamp) || 0),
    conversations,
  };
}

/**
 * Whether an archive is worth downloading.
 *
 * True when the ledger has never synced, or when the server produced the
 * archive after the last synced one. Equality is not enough: re-downloading an
 * archive the ledger already consumed would only reproduce the deduplication
 * cost.
 *
 * @param {{ exportStamp: number }} ledger - current ledger.
 * @param {number} exportedAt - `exported_at` in epoch seconds.
 * @returns {boolean} whether the archive is newer than the last synced one.
 */
export function isNewerExport(ledger, exportedAt) {
  const stamp = Number(exportedAt) || 0;
  if (stamp <= 0) return false;
  return stamp > (Number(ledger.exportStamp) || 0);
}

/**
 * Whether the archive's signed link is close enough to expiry to rebuild it.
 *
 * @param {number} expiresAt - `expires_at` in epoch seconds.
 * @param {number} now - epoch seconds.
 * @param {number} refreshAfterHours - request a rebuild when less than this remains.
 * @returns {boolean} whether a rebuild should be requested.
 */
export function shouldRefreshExport(expiresAt, now, refreshAfterHours) {
  const expiry = Number(expiresAt) || 0;
  if (expiry <= 0) return true;
  if (expiry <= now) return true;
  const remainingHours = (expiry - now) / 3600;
  return remainingHours < Math.max(1, Number(refreshAfterHours) || 24);
}