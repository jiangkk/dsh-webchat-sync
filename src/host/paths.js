/**
 * Where this plugin keeps runtime data.
 *
 * Nothing is written inside the package directory. The bundle is installed as a
 * `link:` to its checkout, so a runtime write there would land in `git status`,
 * would be discarded by an upgrade, and — because `files` does not filter a
 * linked directory — could be packed into a published tarball.
 *
 * One directory under the harness home holds everything, following the
 * precedent of the other local plugins (`~/.dsh/dsh-pet`, `~/.dsh/dsh-market`):
 *
 *   <home>/dsh-webchat-sync/state.json        ledger (which conversations are in)
 *   <home>/dsh-webchat-sync/cache/            downloaded and filtered archives
 *
 * Deleting the whole directory resets the plugin to a full re-sync.
 */

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Directory name this plugin owns under the harness home. */
const DATA_SUBDIR = 'dsh-webchat-sync';

/**
 * The harness home.
 *
 * `DSH_HOME` is what the application itself honours; a launch without it uses
 * `~/.dsh`, which is also the default of the credential store.
 *
 * @returns {string} absolute path.
 */
export function harnessHome() {
  const configured = process.env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim();
  return join(homedir(), '.dsh');
}

/**
 * Expand a leading `~` and resolve the result.
 *
 * Only `~` and `~/…` expand; `~user` is left alone because a plugin should not
 * guess another account's home from a config value.
 *
 * @param {string} value - path from configuration.
 * @param {string} [home] - home directory to expand against; defaults to the OS home.
 * @returns {string} an absolute path, or an empty string for an empty value.
 */
export function expandPath(value, home = homedir()) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  if (text === '~') return home;
  if (text.startsWith('~/') || text.startsWith('~\\')) return resolve(join(home, text.slice(2)));
  return resolve(home, text);
}

/**
 * This plugin's data directory.
 *
 * @param {{ dataDir?: string }} [config] - optional override.
 * @returns {string} absolute path of the data directory.
 */
export function dataDir(config = {}) {
  const explicit = expandPath(config.dataDir);
  if (explicit !== '') return explicit;
  return join(harnessHome(), DATA_SUBDIR);
}

/**
 * The archive cache directory.
 *
 * @param {{ cacheDir?: string, dataDir?: string }} [config] - optional overrides.
 * @returns {string} absolute path of the cache directory.
 */
export function cacheDir(config = {}) {
  const explicit = expandPath(config.cacheDir);
  if (explicit !== '') return explicit;
  return join(dataDir(config), 'cache');
}

/**
 * The ledger file.
 *
 * @param {{ dataDir?: string }} [config] - optional override.
 * @returns {string} absolute path of the state file.
 */
export function stateFile(config = {}) {
  return join(dataDir(config), 'state.json');
}

/**
 * The Workspace that receives imported Sessions.
 *
 * Defaults to `~/code/deepseek-chat-sync`, a directory dedicated to this plugin:
 * the `dsh-better-workspace` fork's pinned "DeepSeek Chat" account keeps
 * `~/code/deepseek-chat`, so the two surfaces stay independent and either can be
 * removed without disturbing the other.
 *
 * @param {{ workspacePath?: string }} [config] - optional override.
 * @returns {string} absolute path of the Workspace directory.
 */
export function workspacePath(config = {}) {
  const explicit = expandPath(config.workspacePath);
  if (explicit !== '') return explicit;
  return join(homedir(), 'code', 'deepseek-chat-sync');
}