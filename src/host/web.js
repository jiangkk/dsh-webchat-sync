/**
 * chat.deepseek.com export API client.
 *
 * The website's export is a SERVER-SIDE background job: the browser asks for it,
 * the archive is built remotely, and the result is published as a 7-day
 * pre-signed URL. Three endpoints cover the whole lifecycle, verified against a
 * live account on 2026-11-19:
 *
 *   GET /api/v0/download_export_history  -> status + signed URL + timestamps
 *   GET /api/v0/export_all               -> (re)build the archive, async
 *   <the signed URL>                     -> the ZIP bytes, no auth header
 *
 * Everything here is `fetch`-based and host-only. Nothing in this module reads
 * the clock or the filesystem, so it is testable with a stub fetch.
 */

/** Origin of the web chat application. */
const ORIGIN = 'https://chat.deepseek.com';

/**
 * A sync failure carrying a stable code so the panel can explain it.
 *
 * Codes: `unauthorized` (token rejected or absent), `http` (unexpected status),
 * `network` (fetch rejected), `shape` (response did not parse as expected),
 * `export-failed` (the server reported a failed export task).
 */
export class SyncError extends Error {
  /**
   * @param {string} code - stable failure code listed on the class.
   * @param {string} message - human-readable diagnostic.
   * @param {{ status?: number, cause?: unknown }} [detail] - transport detail.
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = detail.status;
    if (detail.cause !== undefined) this.cause = detail.cause;
  }
}

/**
 * Build the headers the website sends. `x-client-version` is the web build the
 * endpoints currently accept; it is a header, not a secret, so it lives here.
 *
 * @param {string} token - `localStorage.userToken .value`.
 * @param {{ locale?: string, timezoneOffsetSeconds?: number, deviceId?: string }} [options]
 *   - optional client metadata; the website itself derives these from the browser.
 * @returns {Record<string, string>} headers for one request.
 */
export function clientHeaders(token, options = {}) {
  const {
    locale = 'zh_CN',
    timezoneOffsetSeconds = -new Date().getTimezoneOffset() * 60,
    deviceId = '',
  } = options;
  const headers = {
    authorization: `Bearer ${token}`,
    'x-client-version': '2.8.0',
    'x-client-platform': 'web',
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-locale': locale,
    'x-client-timezone-offset': String(timezoneOffsetSeconds),
    'x-device-model': '',
    accept: '*/*',
  };
  if (deviceId) headers['x-device-id'] = deviceId;
  return headers;
}

/**
 * Turn a fetch rejection into a `network` SyncError, and a non-2xx status into
 * the code the caller should react to.
 *
 * @param {string} label - endpoint name used in the message.
 * @param {Response} response - resolved response, never a rejection.
 * @returns {Promise<unknown>} parsed JSON body.
 */
async function readJson(label, response) {
  if (response.status === 401 || response.status === 403) {
    throw new SyncError('unauthorized', `${label}: the web token was rejected (HTTP ${response.status})`, { status: response.status });
  }
  if (!response.ok) {
    throw new SyncError('http', `${label}: HTTP ${response.status}`, { status: response.status });
  }
  try {
    return await response.json();
  } catch (error) {
    throw new SyncError('shape', `${label}: response was not JSON`, { cause: error });
  }
}

/**
 * Reject a non-zero envelope.
 *
 * The website answers HTTP 200 for a rejected token and puts the verdict in the
 * body (`code: 40003`, "Authorization Failed"), so the envelope — not the status
 * line — decides whether the credential still works.
 *
 * @param {string} label - endpoint name used in the message.
 * @param {unknown} envelope - decoded response body.
 * @returns {Record<string, unknown>} the envelope, once it is known to be ok.
 */
function assertEnvelope(label, envelope) {
  const body = envelope && typeof envelope === 'object' ? envelope : {};
  if (body.code === 0) return body;
  const code = Number(body.code);
  const message = typeof body.msg === 'string' ? body.msg : '';
  if (code === 40003) {
    throw new SyncError('unauthorized', `${label}: the web token was rejected (${message || `code ${code}`})`);
  }
  throw new SyncError('shape', `${label}: envelope code ${String(body.code)} ${message}`.trim());
}

/**
 * @param {string} url - absolute URL.
 * @param {RequestInit} init - fetch options.
 * @param {string} label - endpoint name used in messages.
 * @returns {Promise<Response>} the response, with fetch rejections normalised.
 */
async function request(url, init, label) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error;
    throw new SyncError('network', `${label}: ${error && error.message ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * Read the export task's current state.
 *
 * `exportedAt` is when the archive was produced (epoch seconds); `expiresAt` is
 * when the signed link dies, exactly seven days later. `status` is `FINISHED`
 * once a downloadable archive exists; any other value means the task is still
 * building or has never run in this window.
 *
 * @param {{ token: string, signal?: AbortSignal, timeoutMs?: number, locale?: string, deviceId?: string }} input
 *   - token plus optional transport controls.
 * @returns {Promise<{ status: string, exportedAt: number, expiresAt: number, url: string | null, legacyUrl: string | null }>}
 *   the decoded task state; `url` is null while no archive is ready.
 */
export async function fetchExportState(input) {
  const { token, signal, timeoutMs = 20_000 } = input;
  const response = await request(`${ORIGIN}/api/v0/download_export_history`, {
    method: 'GET',
    headers: clientHeaders(token, input),
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  }, 'download_export_history');
  const body = await readJson('download_export_history', response);
  const envelope = assertEnvelope('download_export_history', body);
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
  const task = data.biz_data && typeof data.biz_data === 'object' ? data.biz_data : {};
  const status = typeof task.status === 'string' ? task.status : 'UNKNOWN';
  const url = typeof task.history_download_url === 'string' && task.history_download_url ? task.history_download_url : null;
  const legacyUrl = typeof task.legacy_history_download_url === 'string' && task.legacy_history_download_url ? task.legacy_history_download_url : null;
  const exportedAt = Number(task.exported_at) || 0;
  const expiresAt = Number(task.expires_at) || 0;
  if (status === 'FAILED') {
    throw new SyncError('export-failed', `download_export_history: the server reported a failed export (biz_code ${String(data.biz_code)})`);
  }
  return { status, exportedAt, expiresAt, url, legacyUrl };
}

/**
 * Ask the server to rebuild the archive.
 *
 * The endpoint answers `biz_code: 1 / EXPORT_TASK_IN_PROGRESS_OR_FINISHED` when
 * a task is already running or a recent archive still exists. That is a normal
 * "not now", so it is reported as `accepted: false` rather than thrown: the
 * caller keeps the current archive and tries again on a later tick.
 *
 * @param {{ token: string, signal?: AbortSignal, timeoutMs?: number, locale?: string, deviceId?: string }} input
 *   - token plus optional transport controls.
 * @returns {Promise<{ accepted: boolean, bizCode: number, bizMessage: string }>} whether a task was started.
 */
export async function requestExport(input) {
  const { token, signal, timeoutMs = 20_000 } = input;
  const response = await request(`${ORIGIN}/api/v0/export_all`, {
    method: 'GET',
    headers: clientHeaders(token, input),
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  }, 'export_all');
  const body = await readJson('export_all', response);
  const envelope = assertEnvelope('export_all', body);
  const data = envelope.data && typeof envelope.data === 'object' ? envelope.data : {};
  const bizCode = Number(data.biz_code) || 0;
  return {
    accepted: bizCode === 0,
    bizCode,
    bizMessage: typeof data.biz_msg === 'string' ? data.biz_msg : '',
  };
}

/**
 * Download the pre-signed archive.
 *
 * The link is NOT an API route: it is a signed object-storage URL, so it must
 * not carry the account token, and it must be fetched with GET — a HEAD request
 * is rejected with 403 by the object store even while the GET succeeds.
 *
 * @param {string} url - `history_download_url` from {@link fetchExportState}.
 * @param {{ signal?: AbortSignal, timeoutMs?: number, maxBytes?: number }} [options]
 *   - transport controls and a hard size ceiling.
 * @returns {Promise<Uint8Array>} the archive bytes.
 */
export async function downloadExport(url, options = {}) {
  const { signal, timeoutMs = 300_000, maxBytes = 512 * 1024 * 1024 } = options;
  const response = await request(url, {
    method: 'GET',
    signal: signal ?? AbortSignal.timeout(timeoutMs),
  }, 'archive download');
  if (!response.ok) {
    throw new SyncError('http', `archive download: HTTP ${response.status}`, { status: response.status });
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SyncError('http', `archive download: ${declared} bytes exceeds the ${maxBytes} byte ceiling`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new SyncError('http', `archive download: ${bytes.byteLength} bytes exceeds the ${maxBytes} byte ceiling`);
  }
  if (bytes.byteLength === 0) {
    throw new SyncError('shape', 'archive download: the response was empty');
  }
  return bytes;
}