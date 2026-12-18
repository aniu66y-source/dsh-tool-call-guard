// client.js — the browser half of @aniu66y/dsh-tool-call-guard: one
// `plugins.detail.section` entry on the bundle's plugin page with
//   - 共计拦截次数：N — read over the package's typert Remote channel
//     (`toolCallGuard/stats`, backed by the Host's own count file), and kept
//     current by one shared `toolCallGuard/watch` stream subscription
//     (default: refresh on every actual interception; optional five-minute
//     timer refresh; optional auto-refresh off — manual refresh always works,
//     the first open always reads, and switching the mode never stops the
//     Host's background counting), and
//   - editable retry settings (maxRetries / retryDelayMs) written through the
//     shared settings form for the profile entry `tool-call-guard`; the Host
//     Config declares those fields volatile, so saving neither restarts the
//     plugin nor touches other patch content.
//
// The section renders null on every other bundle's page. Visible text goes
// through the client locale service (zh/en with identical key sets); styles
// use only --dsw-alias-* / --dsw-radius-* theme tokens and render as React
// elements, so unmounting removes them; class names carry the tcg- prefix.

window.__ModuleLoader__.load({
  id: '@aniu66y/dsh-tool-call-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useSyncExternalStore } = React

    const PACKAGE = '@aniu66y/dsh-tool-call-guard'
    const ROW_ID = 'tool-call-guard'
    const REMOTE_NS = 'toolCallGuard'
    const MAX_RETRIES_LIMIT = 5
    const RETRIES_DEFAULT = 2
    const MIN_DELAY_MS = 500
    const MAX_DELAY_MS = 10000 // shared bound of the Host's retryDelayMs contract
    const DELAY_DEFAULT = 1000 // shared default of the Host's retryDelayMs contract

    // Count-refresh modes. `eachBlock` holds one watch stream subscription,
    // `every5m` refreshes on a five-minute timer, `off` uses manual refresh
    // only. None of them changes how the Host counts or persists.
    const REFRESH_EACH_BLOCK = 'eachBlock'
    const REFRESH_EVERY_5M = 'every5m'
    const REFRESH_OFF = 'off'
    const REFRESH_MODES = [REFRESH_EACH_BLOCK, REFRESH_EVERY_5M, REFRESH_OFF]
    const REFRESH_MODE_DEFAULT = REFRESH_EACH_BLOCK
    const REFRESH_MODE_STORAGE_KEY = PACKAGE + '.statsRefresh'
    // Remembers the projected value that was current when a failed save wrote
    // the browser-local fallback. It lets a later configuration change win
    // over a stale fallback instead of being hidden by it.
    const REFRESH_MODE_OBSERVED_KEY = PACKAGE + '.statsRefreshObserved'
    const REFRESH_INTERVAL_MS = 300000 // the optional five-minute timer
    const WATCH_RETRY_LIMIT = 2 // transient-failure reconnect budget
    const WATCH_RETRY_BACKOFF_MS = 1000 // doubled on the second retry

    function describe(error) {
      return error instanceof Error ? error.message : String(error)
    }

    // Remote failures are shown verbatim; keep their stable code visible too,
    // because the user-facing hint and troubleshooting both key on it.
    function describeFailure(error) {
      if (error !== null && typeof error === 'object' && typeof error.message === 'string') {
        const code = typeof error.code === 'string' ? error.code : undefined
        return code && !error.message.includes(code) ? `${error.message} [${code}]` : error.message
      }
      return String(error)
    }

    // An unmounted / unregistered Host Remote endpoint (for example after a
    // plugin update on a Host that has not restarted yet). Matched on the raw
    // failure details, never by replacing them.
    function looksLikeUnregisteredEndpoint(detail) {
      return typeof detail === 'string' && /(?:HTTP 404|gateway\/(?:invocation|definition)-unavailable|tool-call-guard\/endpoint-missing|endpoint is not mounted|no active Remote method exports)/i.test(detail)
    }

    // ---- Remote plumbing (client half of the two-sided typert contract) ----

    function endpointArgsCodec() {
      return (pkg) => ({
        mode: 'strict',
        typeSymbol: pkg + '/typert#EndpointArgs',
        create: () => ({
          parse(value) {
            if (value === null || typeof value !== 'object' || Array.isArray(value)) {
              throw new TypeError(pkg + ': endpoint args must be a plain object')
            }
            return value
          },
        }),
      })
    }
    const argsCodec = endpointArgsCodec()

    function statsDescriptor(pkg) {
      return {
        id: pkg + '#' + REMOTE_NS + '/stats',
        service: REMOTE_NS,
        namespace: REMOTE_NS,
        method: 'stats',
        invocation: { kind: 'direct' },
        parameters: [{ name: 'args', wire: 'args', source: 'json', codec: argsCodec(pkg) }],
        result: { mode: 'src-json' }, // the gateway passes results through; the caller unwraps the envelope
      }
    }

    /**
     * The live-count push endpoint. The descriptor mirrors the Host TYPERT
     * entry (`mode: 'stream'`, cancellation through `signal`): the Host service
     * yields `{ totalBlocked }` once immediately and once after every actual
     * interception, with no polling and no timer on either side.
     */
    function watchDescriptor(pkg) {
      return {
        id: pkg + '#' + REMOTE_NS + '/watch',
        service: REMOTE_NS,
        namespace: REMOTE_NS,
        method: 'watch',
        mode: 'stream',
        invocation: { kind: 'direct' },
        cancellation: { parameter: 'signal' },
        parameters: [{ name: 'args', wire: 'args', source: 'json', codec: argsCodec(pkg) }],
        result: { mode: 'src-json' },
      }
    }

    /** The remote method answers a RemoteResult envelope {ok,value}|{ok,error}; callers want the raw value. */
    function unwrapRemoteResult(res) {
      if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean') return res
      if (res.ok === true && 'value' in res) return res.value
      if (res.ok === false && res.error && typeof res.error === 'object') {
        const failure = res.error
        const err = new Error('remote ' + (failure.code || 'unknown') + (failure.message ? ': ' + failure.message : ''))
        err.code = failure.code
        err.remote = failure
        throw err
      }
      return res
    }

    // ---- locale dictionaries (identical key sets; en stays Chinese-free) ----

    const DICT_ZH = {
      stats_title: '拦截统计',
      count_label: '共计拦截次数：',
      count_unit: '次',
      count_semantics: '每实际拦截一个畸形工具调用批次计 1 次；自动重试期间再次拦截也会计入（默认配置下同一批最多计 3 次）。数值保存在本机，重启后保留。',
      count_loading: '读取中…',
      count_unavailable: '暂无法读取',
      count_error: '读取失败：{error}',
      error_restart_hint: '若刚刚更新了插件，请完全退出并重启 DSH 后再打开本页；新增的 Host / Remote 端点只在重启后加载。',
      refresh: '刷新',
      refresh_mode_label: '计数刷新',
      refresh_mode_hint: '控制「共计拦截次数」如何自动更新：默认每次实际拦截立即刷新；也可改为每 5 分钟定时刷新或关闭自动刷新。任何模式下都可点「刷新」立即重读；关闭自动刷新只影响显示，后台计数照常进行。',
      refresh_opt_eachBlock: '每次拦截即刷新',
      refresh_opt_every5m: '每 5 分钟定时刷新',
      refresh_opt_off: '关闭自动刷新',
      refresh_mode_local: '此选择已保存在本浏览器（写入插件配置未成功，换浏览器后需重新选择）。',
      refresh_mode_unpersisted: '插件配置写入未成功，且本浏览器存储不可用；刷新页面后该选择可能丢失。',
      settings_title: '重试设置',
      max_retries_label: '重试次数',
      max_retries_hint: '0–5 的整数，每个会话、Agent、回合、步骤独立计数；0 表示拦截后不自动重试。',
      retry_opt_0: '0（拦截后不自动重试）',
      retry_opt_1: '1 次',
      retry_opt_2: '2 次',
      retry_opt_3: '3 次',
      retry_opt_4: '4 次',
      retry_opt_5: '5 次',
      delay_label: '重试延迟（毫秒）',
      delay_hint: '每次重试前等待的时间，单位毫秒（500–10000）；重试次数为 0 时无需填写。',
      save: '保存',
      reset: '重置',
      saved: '已保存 {at}',
      save_rejected: 'Host 拒绝了这次写入：配置可能被更高层级覆盖，或值超出允许范围。',
      invalid_number: '请输入有效整数',
      form_loading: '配置读取中…',
      form_unavailable: '配置暂不可用。',
      unwritable: 'Host 当前不接受该行的写入。',
      error_remote_unavailable: '本部署没有可用的 Remote 服务',
      error_endpoint_missing: '统计端点未挂载',
      error_watch_unavailable: '实时刷新已断开且重连失败（{error}）。可点「刷新」手动读取；若刚更新插件，请重启 DSH 后重新打开本页。',
      error_watch_closed: '推送流意外结束',
    }
    const DICT_EN = {
      stats_title: 'Block statistics',
      count_label: 'Total blocked batches: ',
      count_unit: '',
      count_semantics: 'Each actual interception of a malformed tool-call batch counts once; re-interceptions during automatic retries count as well (at most 3 per batch with the default settings). The value is stored locally and survives restarts.',
      count_loading: 'Loading…',
      count_unavailable: 'Unavailable',
      count_error: 'Failed to read: {error}',
      error_restart_hint: 'If you just updated the plugin, fully quit and restart DSH, then reopen this page; new Host/Remote endpoints load only after a restart.',
      refresh: 'Refresh',
      refresh_mode_label: 'Count refresh',
      refresh_mode_hint: 'How the total updates automatically: immediately on every actual interception (default), every 5 minutes, or never. Manual refresh always works in every mode, and turning auto-refresh off only affects the display — blocking keeps counting in the background.',
      refresh_opt_eachBlock: 'Every block',
      refresh_opt_every5m: 'Every 5 minutes',
      refresh_opt_off: 'Off (manual refresh only)',
      refresh_mode_local: 'Saved in this browser only; writing the plugin configuration failed, so other browsers need to choose again.',
      refresh_mode_unpersisted: 'The plugin configuration write failed and this browser cannot store the choice; it may be lost on reload.',
      settings_title: 'Retry settings',
      max_retries_label: 'Retries',
      max_retries_hint: 'An integer from 0 through 5, counted independently per session, agent, turn, and step; 0 blocks without automatic retries.',
      retry_opt_0: '0 (block, no automatic retries)',
      retry_opt_1: '1',
      retry_opt_2: '2',
      retry_opt_3: '3',
      retry_opt_4: '4',
      retry_opt_5: '5',
      delay_label: 'Retry delay (ms)',
      delay_hint: 'Waiting time before each retry, in milliseconds (500–10000); not required when the retry count is 0.',
      save: 'Save',
      reset: 'Reset',
      saved: 'Saved {at}',
      save_rejected: 'The Host rejected the write: the configuration may be overridden by a higher layer, or a value is out of range.',
      invalid_number: 'Enter a valid integer',
      form_loading: 'Loading configuration…',
      form_unavailable: 'Configuration is not available right now.',
      unwritable: 'The Host is not accepting writes for this row.',
      error_remote_unavailable: 'the Remote service is not available in this deployment',
      error_endpoint_missing: 'the stats endpoint is not mounted',
      error_watch_unavailable: 'Live updates disconnected and reconnecting failed ({error}). Use Refresh to read manually; if you just updated the plugin, restart DSH and reopen this page.',
      error_watch_closed: 'the update stream ended unexpectedly',
    }

    // ---- one stylesheet for the section; unmounting removes it with the component ----

    const CSS = `
.tcg-detail{display:flex;flex-direction:column;gap:12px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit;}
.tcg-card{display:flex;flex-direction:column;gap:10px;padding:14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);min-width:0;}
.tcg-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0;}
.tcg-title{margin:0;flex:none;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);}
.tcg-action{margin-left:auto;flex:none;height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:transparent;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);cursor:pointer;}
.tcg-action:disabled{opacity:.4;cursor:not-allowed;}
.tcg-card-body{display:flex;flex-direction:column;gap:10px;padding:12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover);min-width:0;}
.tcg-count-row{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;}
.tcg-count-value{font-size:22px;font-weight:600;line-height:1.2;color:var(--dsw-alias-label-primary);}
.tcg-count-unit{font-size:13px;color:var(--dsw-alias-label-primary);}
.tcg-note{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}
.tcg-error{margin:0;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere;}
.tcg-ok{margin:0;color:var(--dsw-alias-state-success-primary);font-size:12px;line-height:1.5;}
.tcg-field{display:flex;flex-direction:column;gap:6px;padding:10px 0 0;min-width:0;}
.tcg-field+.tcg-field{border-top:.5px solid var(--dsw-alias-border-l2);}
.tcg-label{font-size:13px;font-weight:500;line-height:1.5;color:var(--dsw-alias-label-primary);}
.tcg-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary);}
.tcg-input{box-sizing:border-box;width:150px;height:34px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.5;}
.tcg-input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default;}
.tcg-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));}
.tcg-mode-select{width:225px;max-width:100%;}
.tcg-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:4px;}
.tcg-save{appearance:none;border:1px solid transparent;border-radius:var(--dsw-radius-md);padding:5px 14px;font:inherit;font-size:13px;line-height:1.5;cursor:pointer;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3);}
.tcg-save:disabled{opacity:.4;cursor:default;}
.tcg-save:focus-visible,.tcg-action:focus-visible,.tcg-input:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px;}
.tcg-reset{border:none;background:none;padding:0;font:inherit;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);cursor:pointer;}
.tcg-reset:disabled{opacity:.4;cursor:default;}
`

    // ---- shared stats store: one snapshot for mount refresh, the watch
    // stream, the five-minute timer, and the manual button ----

    function isOurSubject(props) {
      const pkg = props?.subject?.pkg
      return pkg === PACKAGE || pkg?.name === PACKAGE
    }

    function parseIntStrict(text) {
      const trimmed = String(text ?? '').trim()
      if (!/^\d+$/.test(trimmed)) return undefined
      const value = Number(trimmed)
      return Number.isSafeInteger(value) ? value : undefined
    }

    /** Clamp an integer into [min, max]; anything else falls back to `fallback`. */
    function clampInt(value, min, max, fallback) {
      if (!Number.isInteger(value)) return fallback
      return Math.min(Math.max(value, min), max)
    }

  /**
   * Delay served when the user has not typed one. The single-value
   * `retryDelayMs` wins; the legacy `retryDelaysMs` array contributes its
   * first entry (rounded and clipped like the Host does, so a legacy row
   * shows the value the engine actually runs with); out-of-range or unusable
   * values are clamped or replaced by the default so a stale configuration
   * can never break the page.
   *
   * The Host schema leaves `retryDelayMs` without a default, so the projected
   * snapshot contains it only when it was explicitly configured. A legacy
   * row therefore reaches this function with the single value absent and its
   * array intact, and shows the array's first entry (for example 2000 ms)
   * rather than a default that later saves would silently turn into the real
   * value.
   */
    function servedDelayMs(value) {
      const single = value?.retryDelayMs
      if (Number.isInteger(single)) return clampInt(single, MIN_DELAY_MS, MAX_DELAY_MS, DELAY_DEFAULT)
      const legacy = Array.isArray(value?.retryDelaysMs) ? value.retryDelaysMs[0] : undefined
      const candidate = typeof legacy === 'number' && Number.isFinite(legacy) ? Math.round(legacy) : undefined
      return clampInt(candidate, MIN_DELAY_MS, MAX_DELAY_MS, DELAY_DEFAULT)
    }

    // ---- refresh-mode helpers ----

    function normalizeRefreshMode(value) {
      return REFRESH_MODES.includes(value) ? value : undefined
    }

    /**
     * Read the local fallback together with the projected value it reacted to.
     * A fallback recorded against a different projection is retired at once:
     * the configuration has changed (possibly in another browser) and the old
     * choice must never revive if the projection later returns to that value.
     */
    function storedRefreshState(configured) {
      try {
        const storage = window.localStorage
        if (!storage) return { mode: undefined, observed: undefined }
        const mode = normalizeRefreshMode(storage.getItem(REFRESH_MODE_STORAGE_KEY))
        const observed = normalizeRefreshMode(storage.getItem(REFRESH_MODE_OBSERVED_KEY))
        if (mode !== undefined && configured !== undefined) {
          const retired = observed !== undefined
            ? observed !== configured
            : configured !== REFRESH_MODE_DEFAULT // legacy entry without a marker
          if (retired) {
            storage.removeItem(REFRESH_MODE_STORAGE_KEY)
            storage.removeItem(REFRESH_MODE_OBSERVED_KEY)
            return { mode: undefined, observed: undefined }
          }
        }
        return { mode, observed }
      } catch {
        return { mode: undefined, observed: undefined } // storage can be unavailable in sandboxed frames
      }
    }

    /**
     * Write (or clear, with `mode === undefined`) the browser-local fallback.
     * A plain mode string stays in the primary key so older saved choices keep
     * working; the observed value lives in a companion key. Returns whether
     * the storage actually accepted the operation, so the UI never claims a
     * local save that did not happen.
     */
    function persistStoredRefreshMode(mode, observed) {
      try {
        const storage = window.localStorage
        if (!storage) return false
        if (mode === undefined) {
          storage.removeItem(REFRESH_MODE_STORAGE_KEY)
          storage.removeItem(REFRESH_MODE_OBSERVED_KEY)
          return true
        }
        storage.setItem(REFRESH_MODE_STORAGE_KEY, mode)
        if (observed === undefined) storage.removeItem(REFRESH_MODE_OBSERVED_KEY)
        else storage.setItem(REFRESH_MODE_OBSERVED_KEY, observed)
        return true
      } catch {
        return false
      }
    }

    /**
     * The schema gives `statsRefresh` a default (`eachBlock`), so the projected
     * value is always present and cannot alone distinguish an explicit choice
     * from a default. A local fallback written after a failed save is honored
     * while the projection still matches what was observed at that time (the
     * schema default must not mask it on a remount). Once the projection
     * changes, the configuration is authoritative and `storedRefreshState`
     * retires the stale fallback so it cannot revive on a later remount.
     */
    function resolveRefreshMode(configured, local) {
      if (local.mode !== undefined) {
        if (local.observed === undefined) {
          // Older entries have no observed marker; honor them only where the
          // projection is absent or just the schema default, so an explicitly
          // configured mode is never shadowed by a legacy cached choice.
          if (configured === undefined || configured === REFRESH_MODE_DEFAULT) return local.mode
        } else if (local.observed === configured) {
          return local.mode
        }
      }
      return configured ?? REFRESH_MODE_DEFAULT
    }

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    return {
      inject: ['slots', 'locale', 'configForms', 'remote'],
      apply(ctx) {
        const disposeLocale = ctx.locale.register(PACKAGE, { zh: DICT_ZH, en: DICT_EN })
        const t = ctx.locale.bind(PACKAGE)

        // Bound wrappers, built once at apply time: useSyncExternalStore compares snapshot
        // identity and re-subscribes when `subscribe` changes, so these must stay stable.
        const form = ctx.configForms.get(ROW_ID)
        const ABSENT_FORM_SUBSCRIBE = () => {}
        const ABSENT_FORM_SNAPSHOT = { status: 'unavailable', value: undefined, writable: false }
        const formSubscribe = form === undefined ? ABSENT_FORM_SUBSCRIBE : (listener) => form.subscribe(listener)
        const formSnapshot = form === undefined ? () => ABSENT_FORM_SNAPSHOT : () => form.getSnapshot()

        let statsSnapshot = { state: 'idle', total: null, error: null, at: null, watchError: null }
        const statsListeners = new Set()
        const stats = {
          get: () => statsSnapshot,
          subscribe(listener) {
            statsListeners.add(listener)
            return () => statsListeners.delete(listener)
          },
          set(next) {
            statsSnapshot = next
            for (const listener of [...statsListeners]) listener()
          },
        }

        // Logical clock bumped by every accepted update (watch event, watch
        // failure note). A stats() response only lands when nothing newer was
        // applied while it was in flight — an older response can never
        // overwrite a value the watch stream already delivered.
        let updateClock = 0
        let statsRequestSeq = 0

        let mounting = null
        function endpointMissingError() {
          const error = new Error(t('error_endpoint_missing'))
          error.code = 'tool-call-guard/endpoint-missing'
          return error
        }

        function setWatchError(watchError) {
          if (statsSnapshot.watchError === watchError) return
          stats.set({ ...statsSnapshot, watchError })
        }

        async function mountRemote() {
          const remote = ctx.get('remote')
          if (!remote || typeof remote.$mount !== 'function') {
            throw new Error(t('error_remote_unavailable'))
          }
          if (mounting === null) {
            mounting = remote.$mount({ package: PACKAGE, descriptors: [statsDescriptor(PACKAGE), watchDescriptor(PACKAGE)] })
              .catch((error) => {
                mounting = null
                throw error
              })
          }
          await mounting
        }

        function remoteNamespace() {
          const remote = ctx.get('remote')
          return ctx.get('remote.' + REMOTE_NS) || remote?.[REMOTE_NS]
        }

        async function callStats() {
          await mountRemote()
          const ns = remoteNamespace()
          if (!ns || typeof ns.stats !== 'function') {
            throw endpointMissingError()
          }
          const out = unwrapRemoteResult(await ns.stats({}))
          const total = out && Number.isFinite(out.totalBlocked) ? out.totalBlocked : undefined
          if (total === undefined) throw new Error('stats: unexpected result shape')
          return total
        }

        async function refreshStats() {
          if (statsSnapshot.state === 'loading') return // one read in flight; the button is disabled meanwhile
          const requestSeq = ++statsRequestSeq
          const clockAtStart = updateClock
          const previous = statsSnapshot
          stats.set({ state: 'loading', total: previous.total, error: null, at: previous.at, watchError: previous.watchError })
          try {
            const total = await callStats()
            if (requestSeq !== statsRequestSeq || clockAtStart !== updateClock) return // a newer update already won
            stats.set({ state: 'ready', total, error: null, at: new Date().toLocaleTimeString(), watchError: statsSnapshot.watchError })
          } catch (error) {
            if (requestSeq !== statsRequestSeq || clockAtStart !== updateClock) return
            stats.set({ state: 'error', total: previous.total, error: describeFailure(error), at: previous.at, watchError: statsSnapshot.watchError })
          }
        }

        // ---- watch stream: exactly one subscription shared by every panel ----

        const watch = { users: 0, loop: null, stop: null, failed: false }
        let ensureChain = Promise.resolve()

        function applyWatchItem(raw) {
          const value = unwrapRemoteResult(raw)
          const total = value && Number.isFinite(value.totalBlocked) ? value.totalBlocked : undefined
          if (total === undefined || !Number.isSafeInteger(total) || total < 0) return // tolerate a malformed event
          if (statsSnapshot.state === 'ready' && statsSnapshot.total === total && statsSnapshot.watchError === null) return
          updateClock += 1
          stats.set({ state: 'ready', total, error: null, at: new Date().toLocaleTimeString(), watchError: null })
        }

        // A dead watch feed is separate from the unary read: a successful manual
        // refresh must not hide that live updates are still unavailable, and the
        // raw stream failure stays visible for diagnosis.
        function noteWatchUnavailable(detail) {
          setWatchError(detail)
        }

        async function discardIterator(iterator) {
          try {
            await iterator.return?.()
          } catch {
            // Disposal is best effort; the next acquire opens a fresh stream.
          }
        }

        /**
         * One consuming loop while `users > 0`. Connection failures retry at
         * most WATCH_RETRY_LIMIT times with a growing backoff, re-reading the
         * snapshot after every reconnect; after that the loop gives up, marks
         * the failure on the store, and waits for a fresh acquire. Leaving the
         * loop (mode switch, panel unmount) disposes the Host stream promptly
         * through the iterator's `return`.
         */
        async function runWatchLoop() {
          let requestStop
          const stopPromise = new Promise((resolve) => { requestStop = resolve })
          watch.stop = requestStop
          let retry = 0
          let lastFailure = null
          try {
            while (true) {
              if (watch.users === 0) break
              const wasRetry = retry > 0
              lastFailure = null
              try {
                await mountRemote()
                const ns = remoteNamespace()
                if (!ns || typeof ns.watch !== 'function') throw endpointMissingError()
                const handle = await ns.watch({})
                const iterator = handle?.[Symbol.asyncIterator]?.()
                if (!iterator) throw endpointMissingError()
                if (wasRetry) void refreshStats() // re-read the snapshot after a reconnect
                let sawItem = false
                let stopped = false
                while (true) {
                  const outcome = await Promise.race([
                    iterator.next().then((result) => ({ kind: 'item', result })),
                    stopPromise.then(() => ({ kind: 'stop' })),
                  ])
                  if (outcome.kind === 'stop') {
                    stopped = true
                    break
                  }
                  if (outcome.result.done) break
                  if (!sawItem) {
                    sawItem = true
                    retry = 0 // the retry budget only resets once the stream really delivers
                  }
                  lastFailure = null
                  applyWatchItem(outcome.result.value)
                }
                await discardIterator(iterator)
                if (stopped || watch.users === 0) break
                // The stream closed while live updates are still wanted.
                lastFailure ??= t('error_watch_closed')
                retry += 1
                if (retry > WATCH_RETRY_LIMIT) {
                  watch.failed = true
                  noteWatchUnavailable(lastFailure)
                  break
                }
                await Promise.race([sleep(WATCH_RETRY_BACKOFF_MS * retry), stopPromise])
              } catch (error) {
                if (watch.users === 0) break
                lastFailure = describeFailure(error)
                retry += 1
                if (retry > WATCH_RETRY_LIMIT) {
                  watch.failed = true
                  noteWatchUnavailable(lastFailure)
                  break
                }
                await Promise.race([sleep(WATCH_RETRY_BACKOFF_MS * retry), stopPromise])
              }
            }
          } finally {
            watch.loop = null
            watch.stop = null
          }
        }

        function ensureWatchLoop() {
          const run = ensureChain.then(async () => {
            while (watch.users > 0 && !watch.failed) {
              if (watch.loop) {
                await watch.loop.catch(() => {})
                continue
              }
              watch.loop = runWatchLoop()
              await watch.loop.catch(() => {})
            }
          })
          ensureChain = run.catch(() => {})
        }

        /** Reference-counted acquire: one stream no matter how many panels mount. */
        function acquireWatch() {
          watch.users += 1
          watch.failed = false
          setWatchError(null)
          ensureWatchLoop()
          let released = false
          return () => {
            if (released) return
            released = true
            watch.users -= 1
            if (watch.users === 0) {
              if (watch.stop) watch.stop()
              setWatchError(null)
            }
          }
        }

        // ---- section: count card (with refresh mode) + retry settings card ----

        function GuardPanel(props) {
          const active = isOurSubject(props)
          // `locale: PACKAGE` makes the slot inject `t`; the closure binding is the fallback
          // for an older slot implementation.
          const translate = typeof props?.t === 'function' ? props.t : t
          const snap = useSyncExternalStore(formSubscribe, formSnapshot)
          const statsSnap = useSyncExternalStore(stats.subscribe, stats.get)
          // null = follow the Host snapshot. A draft records text edits plus
          // which retry fields the user actually touched; only touched fields
          // are written on save, so editing the retry count (or the refresh
          // mode) never replaces a legacy delay the user left alone.
          const [draft, setDraft] = useState(null)
          const [busy, setBusy] = useState(false)
          const [savedAt, setSavedAt] = useState(null)
          const [note, setNote] = useState(null)
          const [modeOverride, setModeOverride] = useState(undefined) // undefined = follow snapshot/storage
          const [modeNote, setModeNote] = useState(null)
          const configuredMode = normalizeRefreshMode(snap.value?.statsRefresh)
          const localState = storedRefreshState(configuredMode)
          const refreshMode = modeOverride ?? resolveRefreshMode(configuredMode, localState)
          useEffect(() => {
            if (!active) return undefined
            void refreshStats() // the first open always reads once, in every mode
            if (refreshMode === REFRESH_EACH_BLOCK) {
              return acquireWatch()
            }
            if (refreshMode === REFRESH_EVERY_5M) {
              const timer = setInterval(() => void refreshStats(), REFRESH_INTERVAL_MS)
              return () => clearInterval(timer)
            }
            return undefined // `off`: manual refresh only; the Host keeps counting
            // eslint-disable-next-line react-hooks/exhaustive-deps
          }, [active, refreshMode])
          if (!active) return null

          const loading = snap.status === 'loading'
          const unavailable = snap.status === 'unavailable'

          const servedMaxRetries = Number.isInteger(snap.value?.maxRetries)
            ? snap.value.maxRetries
            : RETRIES_DEFAULT
          const boundedMaxRetries = Math.min(Math.max(servedMaxRetries, 0), MAX_RETRIES_LIMIT)
          const servedDelay = servedDelayMs(snap.value)

          const draftMax = draft ? parseIntStrict(draft.maxRetries) : undefined
          const effectiveMax = draft === null
            ? boundedMaxRetries
            : (draftMax === undefined || draftMax < 0 || draftMax > MAX_RETRIES_LIMIT ? boundedMaxRetries : draftMax)
          const effectiveDelay = draft ? draft.delay : String(servedDelay)
          const editable = !loading && !unavailable && snap.writable !== false && !busy

          function updateDraft(next) {
            setDraft(next)
            setNote(null)
            setSavedAt(null)
          }

          function onMaxRetriesChange(text) {
            updateDraft({
              maxRetries: text,
              delay: effectiveDelay,
              retriesDirty: true,
              delayDirty: draft ? draft.delayDirty === true : false,
            })
          }

          function onDelayChange(text) {
            updateDraft({
              maxRetries: draft ? draft.maxRetries : String(effectiveMax),
              delay: text,
              retriesDirty: draft ? draft.retriesDirty === true : false,
              delayDirty: true,
            })
          }

          /**
           * Persist the count-refresh mode out of the draft flow: the select
           * applies immediately and never touches the retry-settings draft.
           * The plugin configuration wins when the Host accepts the write
           * (and any local fallback is cleared); otherwise the choice
           * degrades to this browser's local storage, remembered against
           * the projected value so a later configuration change wins.
           */
          function onRefreshModeChange(mode) {
            if (mode === undefined) return
            setModeOverride(mode)
            setModeNote(null)
            const observed = configuredMode
            void (async () => {
              let persisted = false
              try {
                if (form && typeof form.set === 'function' && snap.writable !== false) {
                  persisted = await form.set('statsRefresh', mode) === true
                }
              } catch {
                persisted = false
              }
              if (persisted) {
                // The configuration is now authoritative; a stale local
                // choice must never shadow a write made here or elsewhere.
                persistStoredRefreshMode(undefined)
                return
              }
              const localSaved = persistStoredRefreshMode(mode, observed)
              setModeNote(translate(localSaved ? 'refresh_mode_local' : 'refresh_mode_unpersisted'))
            })()
          }

          /**
           * One bounded, valid write set: only the fields the user edited in this
           * draft. The single delay is independent of the retry count, so either
           * field can be written alone; with zero retries the delay is left
           * untouched and need not be edited. Returns null when a touched delay
           * is not a valid integer in the accepted range.
           */
          function plannedWrites() {
            const retries = effectiveMax
            const writes = []
            if (draft?.retriesDirty === true) writes.push(['maxRetries', retries])
            if (draft?.delayDirty === true && retries > 0) {
              const delay = parseIntStrict(effectiveDelay)
              if (delay === undefined || delay < MIN_DELAY_MS || delay > MAX_DELAY_MS) return null
              writes.push(['retryDelayMs', delay])
            }
            return writes
          }

          async function save() {
            const writes = plannedWrites()
            if (writes === null) {
              setNote(translate('invalid_number'))
              return
            }
            if (writes.length === 0) {
              setDraft(null)
              return
            }
            setBusy(true)
            setNote(null)
            try {
              let ok = true
              for (const [key, value] of writes) {
                ok = await form.set(key, value) && ok
              }
              if (ok) {
                setDraft(null)
                setSavedAt(new Date().toLocaleTimeString())
              } else {
                setNote(translate('save_rejected'))
              }
            } catch (error) {
              setNote(describe(error))
            } finally {
              setBusy(false)
            }
          }

          // ---- count card ----

          const countChildren = []
          if (statsSnap.state === 'loading' && statsSnap.total === null) {
            countChildren.push(h('span', { key: 'loading', className: 'tcg-note' }, translate('count_loading')))
          } else if (statsSnap.total === null) {
            countChildren.push(h('span', { key: 'none', className: 'tcg-note' }, translate('count_unavailable')))
          } else {
            countChildren.push(h('span', { key: 'value', className: 'tcg-count-value' }, String(statsSnap.total)))
            if (translate('count_unit')) {
              countChildren.push(h('span', { key: 'unit', className: 'tcg-count-unit' }, translate('count_unit')))
            }
          }

          const refreshModeField = h('div', { className: 'tcg-field' },
            h('label', { className: 'tcg-label', htmlFor: 'tcg-refresh-mode' }, translate('refresh_mode_label')),
            h('select', {
              id: 'tcg-refresh-mode',
              className: 'tcg-input tcg-mode-select',
              value: refreshMode,
              onChange: (event) => onRefreshModeChange(normalizeRefreshMode(event.target.value)),
            },
              ...REFRESH_MODES.map((mode) => h('option', { key: mode, value: mode }, translate('refresh_opt_' + mode)))),
            h('p', { className: 'tcg-hint' }, translate('refresh_mode_hint')),
            modeNote ? h('p', { className: 'tcg-note' }, modeNote) : null)

          const countCard = h('div', { className: 'tcg-card' },
            h('div', { className: 'tcg-head' },
              h('h3', { className: 'tcg-title' }, translate('stats_title')),
              h('button', {
                type: 'button',
                className: 'tcg-action',
                onClick: () => void refreshStats(),
                disabled: statsSnap.state === 'loading',
              }, translate('refresh'))),
            h('div', { className: 'tcg-card-body' },
              h('div', { className: 'tcg-count-row' },
                h('span', { className: 'tcg-label' }, translate('count_label')),
                ...countChildren),
              h('p', { className: 'tcg-note' }, translate('count_semantics')),
              refreshModeField,
              statsSnap.error !== null
                ? h('p', { className: 'tcg-error' }, translate('count_error', { error: statsSnap.error }))
                : null,
              statsSnap.watchError !== null
                ? h('p', { className: 'tcg-error' }, translate('error_watch_unavailable', { error: statsSnap.watchError }))
                : null,
              looksLikeUnregisteredEndpoint(statsSnap.error) || looksLikeUnregisteredEndpoint(statsSnap.watchError)
                ? h('p', { className: 'tcg-note' }, translate('error_restart_hint'))
                : null))

          // ---- settings card ----

          const retryOptions = []
          for (let value = 0; value <= MAX_RETRIES_LIMIT; value += 1) {
            retryOptions.push(h('option', { key: value, value: String(value) }, translate('retry_opt_' + value)))
          }

          const delayField = effectiveMax > 0
            ? h('div', { className: 'tcg-field' },
                h('label', { className: 'tcg-label', htmlFor: 'tcg-delay' }, translate('delay_label')),
                h('input', {
                  id: 'tcg-delay',
                  className: 'tcg-input',
                  type: 'number',
                  min: MIN_DELAY_MS,
                  max: MAX_DELAY_MS,
                  step: 1,
                  value: effectiveDelay,
                  disabled: !editable,
                  onChange: (event) => onDelayChange(event.target.value),
                }),
                h('p', { className: 'tcg-hint' }, translate('delay_hint')))
            : null

          const settingsCard = loading || unavailable
            ? null
            : h('div', { className: 'tcg-card' },
                h('div', { className: 'tcg-head' },
                  h('h3', { className: 'tcg-title' }, translate('settings_title'))),
                h('div', { className: 'tcg-card-body' },
                  h('div', { className: 'tcg-field' },
                    h('label', { className: 'tcg-label', htmlFor: 'tcg-max-retries' }, translate('max_retries_label')),
                    h('select', {
                      id: 'tcg-max-retries',
                      className: 'tcg-input',
                      value: String(effectiveMax),
                      disabled: !editable,
                      onChange: (event) => onMaxRetriesChange(event.target.value),
                    },
                      ...retryOptions),
                    h('p', { className: 'tcg-hint' }, translate('max_retries_hint'))),
                  delayField,
                  h('div', { className: 'tcg-actions' },
                    h('button', {
                      type: 'button',
                      className: 'tcg-save',
                      disabled: !editable || draft === null,
                      onClick: () => void save(),
                    }, translate('save')),
                    h('button', {
                      type: 'button',
                      className: 'tcg-reset',
                      disabled: !editable || draft === null,
                      onClick: () => {
                        setDraft(null)
                        setNote(null)
                        setSavedAt(null)
                      },
                    }, translate('reset')),
                    snap.writable === false ? h('span', { className: 'tcg-error' }, translate('unwritable')) : null,
                    savedAt ? h('span', { className: 'tcg-ok' }, translate('saved', { at: savedAt })) : null,
                    note ? h('span', { className: 'tcg-error' }, note) : null)))

          return h('section', { className: 'tcg-detail' },
            h('style', null, CSS),
            countCard,
            settingsCard)
        }

        // ---- registrations (alive while the bundle is enabled; disposed with the fiber) ----
        ctx.effect(() => disposeLocale, 'tool-call-guard: client locale namespace')
        ctx.effect(() => ctx.slots.inject('plugins.detail.section', () => {
          try {
            return ctx.slots.register({
              name: 'plugins.detail.section',
              id: PACKAGE + '.stats',
              order: 50,
              locale: PACKAGE,
            }, GuardPanel)
          } catch {
            return () => {}
          }
        }), 'tool-call-guard: plugin page section')
      },
    }
  },
})
