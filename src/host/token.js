/**
 * The web session token, read from the DSH credential store.
 *
 * The token is `localStorage.userToken .value` from a signed-in
 * chat.deepseek.com tab: a 64-character bearer string. It is stored as the
 * reference `DEEPSEEK_CHAT_WEB_TOKEN` and never in `cordis.patch.yml`.
 *
 * Resolution is per call, never cached: that read is how a rotated token takes
 * effect without restarting the plugin.
 */

import { SyncError } from './web.js';

/** Credential reference holding the chat.deepseek.com bearer token. */
const TOKEN_REF = 'DEEPSEEK_CHAT_WEB_TOKEN';

/**
 * Read the current token.
 *
 * @param {{ resolve(ref: string): Promise<{ value?: string } | undefined> }} credentials
 *   - the host `credentials` service.
 * @returns {Promise<string>} the bearer token.
 * @throws {SyncError} `unauthorized` when the reference is absent or empty.
 */
export async function resolveToken(credentials) {
  if (!credentials || typeof credentials.resolve !== 'function') {
    throw new SyncError('unauthorized', `the credential service is unavailable, so ${TOKEN_REF} cannot be read`);
  }
  const hit = await credentials.resolve(TOKEN_REF);
  const value = hit && typeof hit.value === 'string' ? hit.value.trim() : '';
  if (value === '') {
    throw new SyncError(
      'unauthorized',
      `${TOKEN_REF} is not set. Sign in at chat.deepseek.com, run `
      + '`localStorage.getItem("userToken")` in the console, and store the "value" field '
      + `as the credential ${TOKEN_REF}.`,
    );
  }
  return value;
}