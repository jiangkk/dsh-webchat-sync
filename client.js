/**
 * dsh-webchat-sync — browser half.
 *
 * Two registrations, sharing one open/closed flag:
 *
 *   sidebar.session.action   a button beside "New session" that opens the panel
 *   shell.overlay            the panel itself: search, paging, and the synced list
 *
 * The panel is an overlay rather than a dock tab so the list keeps the width it
 * was designed at; `shell.overlay` is a root list slot rendered with no props,
 * so the Host status arrives over the plugin's own HTTP routes.
 *
 * Single file because the client module loader resolves `require` by module id,
 * not by path: a relative import would not resolve.
 */

window.__ModuleLoader__.load({
  id: 'dsh-webchat-sync',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    /*
     * The host's own icon set. A plugin should not depend on these internals,
     * but a hand-drawn glyph never lines up with the rest of the product, and a
     * missing export here only costs the icon (see SyncIcon), never the slot.
     */
    let primitives = null;
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives'); } catch { primitives = null; }
    const { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React;

    /** Locale namespace registered below. */
    const NS = 'webchatSync';
    /** Route prefix of the host half. */
    const API = '/plugins/dsh-webchat-sync/api';
    /** Header the host requires on a mutating call. */
    const CSRF_HEADER = 'x-dsh-webchat-sync';
    /** Rows per page in the panel. */
    const PAGE_SIZE = 50;

    /* ------------------------------------------------------------ copy */

    const ZH = {
      'action.label': '同步 DeepSeek 网页对话',
      'panel.title': 'DeepSeek Chat',
      'panel.subtitle': '{n} 个会话',
      'panel.search': '搜索会话标题',
      'panel.close': '关闭',
      'panel.sync': '立即同步',
      'panel.syncing': '同步中…',
      'panel.refresh': '刷新列表',
      'panel.loading': '正在读取会话列表…',
      'panel.empty': '还没有同步过。点「立即同步」从 chat.deepseek.com 拉取。',
      'panel.noResults': '没有匹配的会话',
      'panel.notReady': '同步插件尚未完成首次同步',
      'panel.open': '打开会话',
      'status.never': '尚未同步',
      'status.last': '上次同步 {time}',
      'status.new': '新增 {n} 个',
      'status.pending': '待导入 {n} 个',
      'status.uptodate': '已是最新',
      'status.workspace': '工作区 {path}',
      'status.ledger': '已知 {n} 个会话',
      'pager.prev': '上一页',
      'pager.next': '下一页',
      'pager.page': '第 {page} / {total} 页',
      'error.unauthorized': '网页令牌失效，请重新登录 chat.deepseek.com 并更新凭据',
      'error.network': '无法连接 chat.deepseek.com',
      'error.http': '接口返回异常状态',
      'error.shape': '接口返回了无法识别的数据',
      'error.export-failed': '服务端导出失败',
      'error.internal': '同步失败',
      'error.title': '同步出错',
      'time.now': '刚刚',
      'time.minutes': '{n} 分钟前',
      'time.hours': '{n} 小时前',
      'time.days': '{n} 天前',
    };

    const EN = {
      'action.label': 'Sync DeepSeek web chats',
      'panel.title': 'DeepSeek Chat',
      'panel.subtitle': '{n} conversations',
      'panel.search': 'Search conversation titles',
      'panel.close': 'Close',
      'panel.sync': 'Sync now',
      'panel.syncing': 'Syncing…',
      'panel.refresh': 'Refresh list',
      'panel.loading': 'Loading conversations…',
      'panel.empty': 'Nothing synced yet. Use "Sync now" to pull from chat.deepseek.com.',
      'panel.noResults': 'No conversation matches that search',
      'panel.notReady': 'The sync plugin has not finished its first sync',
      'panel.open': 'Open conversation',
      'status.never': 'Never synced',
      'status.last': 'Synced {time}',
      'status.new': '{n} new',
      'status.pending': '{n} waiting to import',
      'status.uptodate': 'Up to date',
      'status.workspace': 'Workspace {path}',
      'status.ledger': '{n} known conversations',
      'pager.prev': 'Previous',
      'pager.next': 'Next',
      'pager.page': 'Page {page} of {total}',
      'error.unauthorized': 'The web token is no longer valid: sign in again and update the credential',
      'error.network': 'chat.deepseek.com is unreachable',
      'error.http': 'The endpoint answered with an error status',
      'error.shape': 'The endpoint answered with an unexpected shape',
      'error.export-failed': 'The server reported a failed export',
      'error.internal': 'Sync failed',
      'error.title': 'Sync error',
      'time.now': 'just now',
      'time.minutes': '{n} min ago',
      'time.hours': '{n} h ago',
      'time.days': '{n} d ago',
    };

    const JA = { ...EN,
      'panel.search': '会話タイトルを検索', 'panel.sync': '今すぐ同期', 'panel.syncing': '同期中…',
      'panel.empty': 'まだ同期していません。「今すぐ同期」で chat.deepseek.com から取得します。',
      'panel.noResults': '一致する会話がありません', 'status.never': '未同期', 'status.last': '{time} に同期',
      'status.new': '新規 {n} 件', 'status.uptodate': '最新です', 'pager.prev': '前へ', 'pager.next': '次へ',
      'error.network': 'chat.deepseek.com に接続できません', 'time.now': 'たった今', 'time.minutes': '{n} 分前',
      'time.hours': '{n} 時間前', 'time.days': '{n} 日前' };

    const ES = { ...EN,
      'panel.search': 'Buscar títulos de conversación', 'panel.sync': 'Sincronizar ahora', 'panel.syncing': 'Sincronizando…',
      'panel.empty': 'Aún no hay nada sincronizado. Usa «Sincronizar ahora».', 'panel.noResults': 'Ninguna conversación coincide',
      'status.never': 'Nunca sincronizado', 'status.last': 'Sincronizado {time}', 'status.new': '{n} nuevos',
      'status.uptodate': 'Al día', 'pager.prev': 'Anterior', 'pager.next': 'Siguiente',
      'time.now': 'ahora mismo', 'time.minutes': 'hace {n} min', 'time.hours': 'hace {n} h', 'time.days': 'hace {n} d' };

    const FR = { ...EN,
      'panel.search': 'Rechercher les titres', 'panel.sync': 'Synchroniser', 'panel.syncing': 'Synchronisation…',
      'panel.empty': 'Rien de synchronisé. Utilisez « Synchroniser ».', 'panel.noResults': 'Aucune conversation',
      'status.never': 'Jamais synchronisé', 'status.last': 'Synchronisé {time}', 'status.new': '{n} nouvelles',
      'status.uptodate': 'À jour', 'pager.prev': 'Précédent', 'pager.next': 'Suivant',
      'time.now': "à l'instant", 'time.minutes': 'il y a {n} min', 'time.hours': 'il y a {n} h', 'time.days': 'il y a {n} j' };

    const DE = { ...EN,
      'panel.search': 'Titel durchsuchen', 'panel.sync': 'Jetzt synchronisieren', 'panel.syncing': 'Synchronisiere…',
      'panel.empty': 'Noch nichts synchronisiert. „Jetzt synchronisieren“ verwenden.', 'panel.noResults': 'Keine Treffer',
      'status.never': 'Nie synchronisiert', 'status.last': 'Synchronisiert {time}', 'status.new': '{n} neu',
      'status.uptodate': 'Aktuell', 'pager.prev': 'Zurück', 'pager.next': 'Weiter',
      'time.now': 'gerade eben', 'time.minutes': 'vor {n} Min.', 'time.hours': 'vor {n} Std.', 'time.days': 'vor {n} T.' };

    const RU = { ...EN,
      'panel.search': 'Поиск по названиям', 'panel.sync': 'Синхронизировать', 'panel.syncing': 'Синхронизация…',
      'panel.empty': 'Пока ничего не синхронизировано.', 'panel.noResults': 'Ничего не найдено',
      'status.never': 'Не синхронизировано', 'status.last': 'Синхронизировано {time}', 'status.new': 'новых: {n}',
      'status.uptodate': 'Актуально', 'pager.prev': 'Назад', 'pager.next': 'Вперёд',
      'time.now': 'только что', 'time.minutes': '{n} мин назад', 'time.hours': '{n} ч назад', 'time.days': '{n} дн назад' };

    const PT = { ...EN,
      'panel.search': 'Pesquisar títulos', 'panel.sync': 'Sincronizar agora', 'panel.syncing': 'Sincronizando…',
      'panel.empty': 'Nada sincronizado ainda.', 'panel.noResults': 'Nenhuma conversa encontrada',
      'status.never': 'Nunca sincronizado', 'status.last': 'Sincronizado {time}', 'status.new': '{n} novas',
      'status.uptodate': 'Atualizado', 'pager.prev': 'Anterior', 'pager.next': 'Seguinte',
      'time.now': 'agora mesmo', 'time.minutes': 'há {n} min', 'time.hours': 'há {n} h', 'time.days': 'há {n} d' };

    const DICTIONARIES = { zh: ZH, en: EN, ja: JA, es: ES, fr: FR, de: DE, ru: RU, pt: PT };

    /* ----------------------------------------------------------- style */

    const PANEL_CSS = `
.wcs-backdrop{position:fixed;inset:0;z-index:3000;display:flex;align-items:center;justify-content:center;
  padding:24px;background:var(--dsw-alias-bg-mask,rgb(0 0 0 / .46))}
.wcs-card{display:flex;flex-direction:column;width:min(1080px,94vw);max-height:min(760px,88vh);overflow:hidden;
  background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111);
  border:1px solid var(--dsw-alias-border-l1,rgb(0 0 0 / .1));border-radius:14px;
  box-shadow:0 24px 64px rgb(0 0 0 / .3);font-size:14px}
.wcs-head{display:flex;align-items:center;gap:12px;padding:16px 20px;border-bottom:1px solid var(--dsw-alias-border-l1,rgb(0 0 0 / .08))}
.wcs-head h2{margin:0;font-size:16px;font-weight:600;line-height:1.3}
.wcs-head .wcs-count{font-size:12.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a);margin-left:2px}
.wcs-spacer{flex:1 1 auto}
.wcs-btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;font-size:13px;font-family:inherit;
  color:var(--dsw-alias-label-primary,#111);background:transparent;border:1px solid var(--dsw-alias-border-l1,rgb(0 0 0 / .12));
  border-radius:8px;cursor:pointer;white-space:nowrap}
.wcs-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgb(0 0 0 / .05))}
.wcs-btn:disabled{opacity:.55;cursor:default}
.wcs-btn.primary{color:var(--dsw-alias-label-on-color,#fff);background:var(--dsw-alias-button-primary-fill,#2563c9);border-color:transparent}
.wcs-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#1f57b0)}
.wcs-btn.icon{width:32px;padding:0;justify-content:center}
.wcs-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#247bbf);outline-offset:2px}
.wcs-status{display:flex;flex-wrap:wrap;gap:6px 16px;padding:10px 20px;font-size:12.5px;
  color:var(--dsw-alias-label-secondary,#666);border-bottom:1px solid var(--dsw-alias-border-l1,rgb(0 0 0 / .06))}
.wcs-status .wcs-err{color:var(--dsw-alias-state-error-primary,#d33);flex-basis:100%}
.wcs-tools{display:flex;align-items:center;gap:10px;padding:14px 20px 10px}
.wcs-search{flex:1 1 auto;min-width:0;height:36px;padding:0 12px;font-size:13.5px;font-family:inherit;
  color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-bg-layer-1,transparent);
  border:1px solid var(--dsw-alias-border-l1,rgb(0 0 0 / .12));border-radius:8px;box-sizing:border-box}
.wcs-search:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#247bbf);
  box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,rgb(36 123 191 / .2))}
.wcs-list{flex:1 1 auto;min-height:0;overflow-y:auto;padding:4px 12px 12px;display:flex;flex-direction:column;gap:2px}
.wcs-row{display:flex;align-items:center;gap:14px;width:100%;min-height:42px;padding:8px 10px;box-sizing:border-box;
  text-align:left;font-family:inherit;font-size:13.5px;color:inherit;background:transparent;border:0;border-radius:8px;cursor:pointer}
.wcs-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgb(0 0 0 / .05))}
.wcs-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#247bbf);outline-offset:-2px}
.wcs-row-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wcs-row-time{flex:0 0 auto;font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8a);white-space:nowrap}
.wcs-note{padding:32px 24px;text-align:center;font-size:13.5px;color:var(--dsw-alias-label-tertiary,#8a8a8a)}
.wcs-foot{display:flex;align-items:center;gap:12px;padding:12px 20px;border-top:1px solid var(--dsw-alias-border-l1,rgb(0 0 0 / .08));
  font-size:12.5px;color:var(--dsw-alias-label-secondary,#666)}
.wcs-foot .wcs-page{white-space:nowrap}
.wcs-trigger{flex:none;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;
  box-sizing:border-box;border:0.5px solid transparent;border-radius:var(--dsw-radius-md,10px);background:transparent;
  color:var(--dsw-alias-label-primary,#111);cursor:pointer}
.wcs-trigger.wcs-wide{width:38px;height:38px;border-color:var(--dsw-alias-border-l3,rgb(0 0 0 / .12));
  background:var(--dsw-alias-button-elevated-fill,#fff)}
@media (hover:hover){
  .wcs-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgb(0 0 0 / .06))}
  .wcs-trigger.wcs-wide:hover{background:var(--dsw-alias-button-floating-hover,rgb(0 0 0 / .04))}
}
.wcs-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#247bbf));outline-offset:-2px}
`;

    /* ----------------------------------------------------------- store */

    /**
     * A two-field external store for the open flag, so the sidebar button and
     * the overlay share one state without either owning the other.
     * @returns {{ get(): boolean, set(next: boolean): void, subscribe(listener: () => void): () => void, use(): boolean }} the store.
     */
    function createOpenStore() {
      let open = false;
      const listeners = new Set();
      const emit = () => { for (const listener of listeners) listener(); };
      return {
        get: () => open,
        set(next) {
          if (open === next) return;
          open = next;
          emit();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        use() {
          if (typeof useSyncExternalStore !== 'function') return false;
          return useSyncExternalStore(
            (listener) => {
              listeners.add(listener);
              return () => { listeners.delete(listener); };
            },
            () => open,
            () => false,
          );
        },
      };
    }

    /* ------------------------------------------------------------- api */

    /**
     * Call one host route.
     * @param {string} path - path under the API prefix.
     * @param {{ method?: string, body?: unknown }} [options] - request options.
     * @returns {Promise<any>} decoded JSON body.
     */
    async function callApi(path, options = {}) {
      const method = options.method ?? 'GET';
      const headers = { accept: 'application/json' };
      if (method !== 'GET') headers[CSRF_HEADER] = '1';
      if (options.body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(API + path, {
        method,
        headers,
        credentials: 'same-origin',
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    }

    /**
     * One in-flight relay, so a background drain and the panel never post twice.
     * @type {Promise<any> | null}
     */
    let relayInFlight = null;

    /**
     * Hand the host's staged archive to the official importer.
     *
     * The converter lives inside the DSH installation and is not exported, so a
     * plugin cannot call it. The page can: it is the owner peer, and the official
     * upload route accepts a raw archive at
     * `api/deepseek-chat-import/archive?workspaceId=…` with an ndjson answer.
     * That is the same route the sidebar's upload button uses, so the conversion
     * stays entirely inside the shipped plugin.
     *
     * @param {{ refreshSessions?: () => Promise<void>, signal?: AbortSignal }} options
     *   - list refresh and cancellation.
     * @returns {Promise<{ skipped?: true, ok?: boolean, imported?: number }>} what happened.
     */
    async function drainPending(options = {}) {
      if (relayInFlight !== null) return relayInFlight;
      const { refreshSessions, signal } = options;
      relayInFlight = (async () => {
        try {
          const status = await callApi('/status');
          const pending = status?.pending;
          if (!pending || !pending.id) return { skipped: true };
          const archive = await fetch(`${API}/pending/archive`, { credentials: 'same-origin', signal });
          if (!archive.ok) throw new Error(`staged archive: HTTP ${archive.status}`);
          const blob = await archive.blob();
          const url = new URL(
            `api/deepseek-chat-import/archive?${new URLSearchParams({ workspaceId: pending.workspaceId })}`,
            document.baseURI,
          );
          const bridge = typeof window !== 'undefined' ? window.__DSH_TRANSPORT__ : undefined;
          const carrier = bridge && typeof bridge.fetch === 'function' ? bridge.fetch : fetch;
          const response = await carrier(url.href, {
            method: 'POST',
            body: blob,
            headers: { 'content-type': 'application/octet-stream' },
            signal,
          });
          if (!response.ok) throw new Error(`import upload: HTTP ${response.status}`);
          const text = await response.text();
          let outcome = null;
          for (const line of text.split('\n')) {
            if (line.trim() === '') continue;
            let parsed;
            try { parsed = JSON.parse(line); } catch { continue; }
            // Progress lines carry no UI of their own; only the outcome matters here.
            if (parsed && parsed.outcome) outcome = parsed.outcome;
          }
          if (outcome === null) throw new Error('the importer returned no outcome line');
          const ok = outcome.ok === true;
          const skipped = ok && Array.isArray(outcome.value?.skipped)
            ? outcome.value.skipped.map((entry) => entry && entry.conversationId).filter(Boolean)
            : [];
          await callApi('/complete', {
            method: 'POST',
            body: { id: pending.id, ok, skipped, message: ok ? '' : String(outcome.error?.message ?? '') },
          });
          if (typeof refreshSessions === 'function') await refreshSessions();
          return { ok, imported: ok ? (outcome.value?.sessionIds?.length ?? 0) : 0 };
        } catch (error) {
          // A silent failure here is what makes "sync does nothing" impossible to
          // diagnose, so the reason is forwarded to the Host and shown in the panel.
          const message = error instanceof Error ? error.message : String(error);
          await callApi('/relay-error', { method: 'POST', body: { message } }).catch(() => {});
          throw error;
        }
      })().finally(() => { relayInFlight = null; });
      return relayInFlight;
    }

    /* ----------------------------------------------------------- utils */

    /**
     * Format a timestamp for a list row.
     * @param {number} value - epoch milliseconds.
     * @param {number} now - current epoch milliseconds.
     * @param {(key: string, params?: object) => string} t - translator.
     * @returns {string} relative text for recent values, otherwise a date.
     */
    function timeText(value, now, t) {
      const ms = Number(value) || 0;
      if (ms <= 0) return '';
      const minutes = Math.floor((now - ms) / 60_000);
      if (minutes < 1) return t('time.now');
      if (minutes < 60) return t('time.minutes', { n: minutes });
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return t('time.hours', { n: hours });
      const days = Math.floor(hours / 24);
      if (days < 7) return t('time.days', { n: days });
      const date = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }

    /**
     * Build one session row from the client session store.
     * @param {any} summary - session summary from `useSessions`.
     * @param {number} now - current epoch milliseconds.
     * @param {(key: string, params?: object) => string} t - translator.
     * @returns {{ id: string, title: string, updatedAt: number, time: string } | null} the row, or null when the summary is missing.
     */
    function rowOf(summary, now, t) {
      if (!summary || typeof summary !== 'object') return null;
      const updatedAt = Number(summary.updatedAt) || 0;
      const title = typeof summary.title === 'string' && summary.title !== ''
        ? summary.title
        : typeof summary.displayTitle === 'string' && summary.displayTitle !== ''
          ? summary.displayTitle
          : String(summary.id ?? '');
      return { id: String(summary.id ?? ''), title, updatedAt, time: timeText(updatedAt, now, t) };
    }

    /* ------------------------------------------------------- components */

    /**
     * The sync glyph: the host's refresh icon when this build exposes it, else a
     * plain arc-and-arrow fallback so the button is never empty.
     * @param {{ size?: number }} props - rendered size in pixels.
     * @returns {any} the icon element.
     */
    function SyncIcon(props) {
      const size = props.size ?? 16;
      const Host = primitives ? primitives.IconRefreshOutlineRegular : undefined;
      if (Host) return h(Host, { size });
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
        style: { display: 'block' },
      },
      h('path', {
        d: 'M12.8 7.2A5.2 5.2 0 1 0 13 9.6',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round',
      }),
      h('path', { d: 'M12.8 3.6v3.6h-3.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }));
    }

    /**
     * Create the two registered components against one open store.
     * @param {{ open: ReturnType<typeof createOpenStore>, t: (key: string, params?: object) => string }} deps
     *   - shared state and the bound translator.
     * @returns {{ Trigger: Function, Panel: Function }} the components.
     */
    function createComponents({ open, t }) {
      /**
       * The sidebar action layer: the New-session row content plus one button.
       * @param {any} props - slot props, including `children` and `wide`.
       * @returns {any} the row content followed by the trigger.
       */
      function Trigger(props) {
        const translator = typeof props.t === 'function' ? props.t : t;
        const wide = props.wide !== false;
        const label = translator('action.label');
        // This row is always mounted, so it is where a staged archive gets
        // imported even while the panel is closed.
        useEffect(() => {
          const drain = () => {
            const relay = props.drainPending;
            if (typeof relay === 'function') void relay().catch(() => { /* reported by the next status poll */ });
          };
          const first = setTimeout(drain, 5_000);
          const interval = setInterval(drain, 5 * 60_000);
          return () => { clearTimeout(first); clearInterval(interval); };
        }, [props.drainPending]);
        return h(React.Fragment, null,
          props.children,
          h('style', { key: 'style' }, PANEL_CSS),
          h('button', {
            key: 'trigger',
            type: 'button',
            className: wide ? 'wcs-trigger wcs-wide' : 'wcs-trigger',
            title: label,
            'aria-label': label,
            onClick: () => { open.set(true); },
          }, h(SyncIcon, { size: wide ? 16 : 18 })));
      }

      /**
       * The panel itself, rendered into `shell.overlay`.
       * @param {any} props - global slot props (`useSessions`, `useWorkspaces`).
       * @returns {any} the overlay, or null while closed.
       */
      function Panel(props) {
        const isOpen = open.use();
        if (!isOpen) return null;
        return h(PanelBody, props);
      }

      /**
       * The open panel: status strip, search, paged list.
       * @param {any} props - global slot props.
       * @returns {any} the overlay.
       */
      function PanelBody(props) {
        const translator = typeof props.t === 'function' ? props.t : t;
        const useSessions = props.useSessions;
        const useWorkspaces = props.useWorkspaces;
        const [status, setStatus] = useState(null);
        const [statusError, setStatusError] = useState(null);
        const [busy, setBusy] = useState(false);
        const [query, setQuery] = useState('');
        const [page, setPage] = useState(0);
        const [now, setNow] = useState(() => Date.now());
        const searchRef = useRef(null);
        const titleId = 'wcs-panel-title';

        const sessions = typeof useSessions === 'function' ? useSessions((state) => state) : null;
        const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces((state) => state.items) : null;

        /**
         * Re-read the host status.
         * @returns {Promise<void>} resolves after the state update.
         */
        const loadStatus = useCallback(async () => {
          try {
            const body = await callApi('/status');
            setStatus(body);
            setStatusError(null);
          } catch (error) {
            setStatusError(error instanceof Error ? error.message : String(error));
          }
        }, []);

        useEffect(() => {
          void loadStatus();
          const relay = props.drainPending;
          if (typeof relay === 'function') {
            void relay().then(() => loadStatus()).catch(() => { /* the status strip shows the failure */ });
          }
          const poll = setInterval(() => { void loadStatus(); }, 20_000);
          const tick = setInterval(() => { setNow(Date.now()); }, 30_000);
          return () => { clearInterval(poll); clearInterval(tick); };
        }, [loadStatus, props.drainPending]);

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape') { open.set(false); return; }
            if (event.key === '/' && document.activeElement !== searchRef.current) {
              event.preventDefault();
              searchRef.current?.focus();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => { document.removeEventListener('keydown', onKey); };
        }, []);

        useEffect(() => {
          if (!status?.pending?.id) return undefined;
          const relay = props.drainPending;
          if (typeof relay !== 'function') return undefined;
          void relay().then(() => loadStatus()).catch(() => { void loadStatus(); });
          return undefined;
        }, [status?.pending?.id, props.drainPending, loadStatus]);

        useEffect(() => {
          const timer = setTimeout(() => { searchRef.current?.focus(); }, 30);
          return () => { clearTimeout(timer); };
        }, []);

        const targetPath = status?.paths?.workspacePath ?? '';

        const rows = useMemo(() => {
          if (!sessions || !Array.isArray(sessions.ids)) return [];
          const list = Array.isArray(workspaces) ? workspaces : [];
          const workspace = list.find((item) => item && item.path === targetPath);
          const ids = workspace && Array.isArray(workspace.sessionIds) ? workspace.sessionIds : sessions.ids;
          const out = [];
          for (const id of ids) {
            const row = rowOf(sessions.byId?.[id], now, translator);
            if (row !== null) out.push(row);
          }
          out.sort((left, right) => (right.updatedAt - left.updatedAt) || (left.id < right.id ? -1 : 1));
          return out;
        }, [sessions, workspaces, targetPath, now, translator]);

        const matched = useMemo(() => {
          const needle = query.trim().toLowerCase();
          if (needle === '') return rows;
          return rows.filter((row) => row.title.toLowerCase().includes(needle));
        }, [rows, query]);

        const pageCount = Math.max(1, Math.ceil(matched.length / PAGE_SIZE));
        const safePage = Math.min(page, pageCount - 1);
        const visible = matched.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

        useEffect(() => { setPage(0); }, [query]);

        /**
         * Run one sync, then refresh the session list so new Sessions appear.
         * @returns {Promise<void>} resolves when both finish.
         */
        const syncNow = useCallback(async () => {
          setBusy(true);
          try {
            const body = await callApi('/sync', { method: 'POST' });
            if (body && body.status) setStatus((current) => ({ ...current, ...body.status, paths: current?.paths }));
            if (body && body.ok === false && body.error) setStatusError(body.error.message);
            else setStatusError(null);
            const relay = props.drainPending;
            if (typeof relay === 'function') await relay();
          } catch (error) {
            setStatusError(error instanceof Error ? error.message : String(error));
          } finally {
            const refresh = props.refreshSessions;
            if (typeof refresh === 'function') await refresh();
            setBusy(false);
          }
        }, [props.refreshSessions, props.drainPending]);

        const running = busy || status?.running === true;
        const errorCode = status?.error?.code;
        const errorText = errorCode ? translator(`error.${errorCode}`) : '';
        const lastResult = status?.lastResult;
        const lastText = status?.lastSuccessAt ? translator('status.last', { time: timeText(status.lastSuccessAt, now, translator) }) : translator('status.never');

        return h('div', {
          className: 'wcs-backdrop',
          role: 'presentation',
          onMouseDown: (event) => { if (event.target === event.currentTarget) open.set(false); },
        },
        h('style', null, PANEL_CSS),
        h('div', {
          className: 'wcs-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
        },
        h('div', { className: 'wcs-head' },
          h('h2', { id: titleId }, translator('panel.title')),
          h('span', { className: 'wcs-count' }, translator('panel.subtitle', { n: matched.length })),
          h('span', { className: 'wcs-spacer' }),
          h('button', {
            type: 'button',
            className: `wcs-btn${running ? '' : ' primary'}`,
            disabled: running,
            onClick: () => { void syncNow(); },
          }, h(SyncIcon, { size: 14 }), running ? translator('panel.syncing') : translator('panel.sync')),
          h('button', {
            type: 'button',
            className: 'wcs-btn icon',
            title: translator('panel.close'),
            'aria-label': translator('panel.close'),
            onClick: () => { open.set(false); },
          }, h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', 'aria-hidden': true, style: { display: 'block' } },
            h('path', { d: 'M2 2l10 10M12 2L2 12', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' })))),
        h('div', { className: 'wcs-status' },
          h('span', null, lastText),
          status?.pending ? h('span', null, translator('status.pending', { n: status.pending.conversations })) : null,
          lastResult && lastResult.imported > 0 ? h('span', null, translator('status.new', { n: lastResult.imported })) : null,
          lastResult && lastResult.imported === 0 && lastResult.upToDate === false ? h('span', null, translator('status.uptodate')) : null,
          status?.ledgerCount ? h('span', null, translator('status.ledger', { n: status.ledgerCount })) : null,
          targetPath ? h('span', null, translator('status.workspace', { path: targetPath })) : null,
          (errorCode || statusError || status?.relayError)
            ? h('span', { className: 'wcs-err' },
              `${translator('error.title')}: `
              + [errorText, statusError, status?.relayError?.message].filter(Boolean).join(' — '))
            : null),
        h('div', { className: 'wcs-tools' },
          h('input', {
            ref: searchRef,
            className: 'wcs-search',
            type: 'search',
            value: query,
            placeholder: translator('panel.search'),
            'aria-label': translator('panel.search'),
            onChange: (event) => { setQuery(event.target.value); },
          })),
        h('div', { className: 'wcs-list' },
          visible.length === 0
            ? h('div', { className: 'wcs-note' }, rows.length === 0 ? translator('panel.empty') : translator('panel.noResults'))
            : visible.map((row) => h('button', {
              key: row.id,
              type: 'button',
              className: 'wcs-row',
              title: row.title,
              onClick: () => {
                const navigate = props.openSession;
                if (typeof navigate === 'function') {
                  open.set(false);
                  navigate(row.id);
                }
              },
            },
            h('span', { className: 'wcs-row-title' }, row.title),
            h('span', { className: 'wcs-row-time' }, row.time)))),
        matched.length > PAGE_SIZE
          ? h('div', { className: 'wcs-foot' },
            h('button', {
              type: 'button', className: 'wcs-btn', disabled: safePage <= 0,
              onClick: () => { setPage((value) => Math.max(0, value - 1)); },
            }, translator('pager.prev')),
            h('span', { className: 'wcs-page' }, translator('pager.page', { page: safePage + 1, total: pageCount })),
            h('button', {
              type: 'button', className: 'wcs-btn', disabled: safePage >= pageCount - 1,
              onClick: () => { setPage((value) => Math.min(pageCount - 1, value + 1)); },
            }, translator('pager.next')))
          : null));
      }

      return { Trigger, Panel };
    }

    /* ------------------------------------------------------------ apply */

    return {
      inject: ['slots', 'locale'],

      /**
       * Register the dictionaries and both slot entries.
       * @param {any} ctx - browser plugin context.
       * @returns {void}
       */
      apply(ctx) {
        const open = createOpenStore();
        ctx.effect(
          () => ctx.locale.register(NS, DICTIONARIES),
          'webchat-sync: dictionaries',
        );

        const t = typeof ctx.locale.bind === 'function'
          ? ctx.locale.bind(NS)
          : (key, params) => {
            const text = EN[key] ?? key;
            return params ? text.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? '')) : text;
          };

        const uiWorkspace = ctx.get('uiWorkspace');
        const sessions = ctx.get('sessions');
        const face = {
          openSession: (sessionId) => {
            if (uiWorkspace && typeof uiWorkspace.openSession === 'function') uiWorkspace.openSession(sessionId);
          },
          refreshSessions: async () => {
            if (sessions && typeof sessions.refresh === 'function') await sessions.refresh();
          },
        };
        face.drainPending = () => drainPending({ refreshSessions: face.refreshSessions });

        const { Trigger, Panel } = createComponents({ open, t });

        /**
         * Bind the shared face onto a slot component without dropping the
         * framework's own props.
         * @param {any} Component - component to wrap.
         * @returns {Function} the slot component.
         */
        const withFace = (Component) => function WebchatSyncSlot(props) {
          return h(Component, { ...face, ...props });
        };

        // HOC layers nest by ascending `order`, lowest outermost, and each layer
        // appends its own element after the content it wraps — so a negative order
        // puts this button to the right of the import trigger that wraps the row.
        ctx.slots.inject('sidebar.session.action', () => ctx.slots.register({
          name: 'sidebar.session.action',
          id: 'webchat-sync',
          order: -10,
          locale: NS,
        }, withFace(Trigger)));

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'webchat-sync',
          locale: NS,
        }, withFace(Panel)));
      },
    };
  },
});