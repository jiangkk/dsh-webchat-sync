# DeepSeek web chat sync

Keeps a DSH Workspace in step with your chat.deepseek.com account, and shows the
result in a full-screen panel.

## How a sync works

1. The plugin reads the credential `DEEPSEEK_CHAT_WEB_TOKEN` and asks
   chat.deepseek.com for its export state.
2. If the server has produced an archive since the last sync, it downloads it.
   The archive is a complete export, typically tens of megabytes.
3. It compares every conversation's `id` and `updated_at` against a local
   ledger, then rebuilds a small archive holding only the conversations the
   ledger has not seen.
4. That archive goes through the official DeepSeek export converter, so each
   conversation becomes a real Session in the target Workspace — titles,
   original timestamps, reasoning, web-search cards, read links, and attached
   images included.
5. The imported ids are written to the ledger. Nothing is imported twice.

Deleting the ledger file (`<dataDir>/state.json`) forces a full re-sync.

## The panel

A button beside **New session** opens a full-screen panel. It lists the synced
conversations newest first, with title search, paging, a live sync status line,
and **Sync now**. Clicking a row opens that Session. Escape closes the panel and
`/` focuses the search box.

## Keeping the archive fresh

DeepSeek publishes each export as a download link valid for seven days, and
rebuilding is a background job that takes a few minutes. When the current link
has less than `refreshAfterHours` left, the plugin asks for a rebuild; if the
server answers that one is already running or recently produced, that is treated
as "not now" and retried on a later tick.

## Limits

- The endpoints are undocumented. They were verified against export format
  version 3 in November 2026; a changed response is reported in the panel rather
  than guessed at.
- A conversation that was already imported is not updated when you continue it
  on the website. Set `updatedPolicy` to `reimport` to import the newer copy as
  a second Session.
- One batch imports at most `maxSessions` conversations. The next batch is taken
  from the same cached archive without downloading it again, and the archive
  counts as consumed only once every new conversation in it has been imported.