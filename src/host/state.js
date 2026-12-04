/**
 * Ledger persistence: one JSON file, written atomically.
 *
 * Deliberately not `ctx.storageDomain`. A domain is a table of records opened
 * through a host service that a composition may or may not mount; this plugin
 * keeps exactly one blob and must work in any profile that can run it, so the
 * ledger is a plain file in the plugin's own data directory. It is inspectable,
 * hand-editable, and deleting it is the documented way to force a full re-sync.
 *
 * Writes go to a sibling temporary file and are renamed into place, so a crash
 * mid-write leaves the previous ledger intact instead of a truncated one.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { normalizeLedger } from './ledger.js';

/**
 * Create the ledger store.
 *
 * @param {{ file: string }} options - absolute path of the state file.
 * @returns {{ load(): Promise<ReturnType<typeof normalizeLedger>>, save(ledger: unknown): Promise<void>, file: string }} the store.
 */
export function createStateStore({ file }) {
  return {
    file,

    /**
     * Read the ledger; a missing or corrupt file yields an empty ledger.
     * @returns {Promise<ReturnType<typeof normalizeLedger>>} the ledger.
     */
    async load() {
      let text;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if (error && error.code === 'ENOENT') return normalizeLedger(undefined);
        throw error;
      }
      try {
        return normalizeLedger(JSON.parse(text));
      } catch {
        return normalizeLedger(undefined);
      }
    },

    /**
     * Replace the ledger on disk.
     * @param {unknown} ledger - value to persist; normalised before writing.
     * @returns {Promise<void>} resolves once the rename is durable.
     */
    async save(ledger) {
      const normalised = normalizeLedger(ledger);
      await mkdir(dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(normalised, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, file);
    },
  };
}