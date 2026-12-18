import { isJsonObject, type JsonObject } from "../../agent-relay/protocol"
import { DebuggerHub } from "../debugger-hub"
import { PageScripts } from "../page-scripts"
import { FOREIGN_FRAME, NOT_ATTACHED, number, PROTECTED_UI_ERROR, sleep, string, text, TIMED_OUT, withTimeout, type AgentRelayLog } from "./wire"

export type EvictMode = "autofill-menu" | "all"
export type EvictResult = { readonly removed: number; readonly preserved: boolean }

const EVICT_TIMEOUT = 1_500

// about:blank with a fragment crashes Chrome and Vivaldi when navigated through CDP; the fragment means nothing on
// about:blank, so send plain about:blank instead. The current page isn't checked, and url spelling varies.
function aboutBlankNavigation(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === "about:" && parsed.pathname.toLowerCase() === "blank" && parsed.search === "" && url.includes("#")) return "about:blank"
  } catch {
    // Not a URL: leave it for Chrome to reject.
  }
  return url
}

export function createRelayDebugger(deps: {
  readonly log: AgentRelayLog
  readonly relayTabs: Set<number>
  readonly notify: () => void
  readonly forget: (tabId: number) => void
  readonly preserveOnDetach: (tabId: number) => boolean
  readonly send: (message: JsonObject) => void
}) {
  /** Re-attaches the relay to a tab whose debugger dropped. */
  const reattach = (tabId: number): Promise<{ ok: true } | { ok: false; protectedUi: boolean }> =>
    DebuggerHub.attach(tabId).then(
      () => {
        // A new attachment starts without the relay's focus emulation, which keeps a background tab from throttling.
        void chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined)
        if (!deps.relayTabs.has(tabId)) {
          deps.relayTabs.add(tabId)
          deps.notify()
        }
        return { ok: true as const }
      },
      (error: unknown) => {
        const message = text(error)
        deps.log.add("reattach.error", { tabId, error: message })
        return { ok: false as const, protectedUi: PROTECTED_UI_ERROR.test(message) }
      },
    )

  /**
   * Asks the tab's content script to evict blocking foreign extension frames:
   * - `"autofill-menu"` surgically removes only inline autofill dropdowns (e.g. 1Password `com-1password-menu`) and
   *   refuses to touch the DOM if any auth/passkey modal or unknown foreign frame is present.
   * - `"all"` runs only on explicit relay authorization (`press Escape` or mid-`fill`/`type`).
   * Never evicts while a handoff is waiting on the user.
   */
  const evictForeignFrames = async (tabId: number, mode: EvictMode): Promise<EvictResult> => {
    if (deps.preserveOnDetach(tabId)) return { removed: 0, preserved: true }
    const result: unknown = await withTimeout(
      PageScripts.send(tabId, { action: "evict-extension-frames", mode }).catch(() => undefined),
      EVICT_TIMEOUT,
    )
    const removed = result !== TIMED_OUT && isJsonObject(result) && typeof result.removed === "number" ? result.removed : 0
    const preserved = result !== TIMED_OUT && isJsonObject(result) && result.preserved === true
    if (removed > 0 || preserved) deps.log.add("evict", { tabId, mode, removed, ...(preserved ? { preserved: true } : {}) })
    return { removed, preserved }
  }

  const sendCommand = async (params: JsonObject | undefined): Promise<JsonObject> => {
    const tabId = number(params, "tabId")
    const method = string(params, "method")
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined
    const evict = params?.evict === true
    const cdpParams = isJsonObject(params?.params) ? params.params : undefined
    const navigateUrl = method === "Page.navigate" && typeof cdpParams?.url === "string" ? aboutBlankNavigation(cdpParams.url) : undefined
    const sendParams = navigateUrl !== undefined && navigateUrl !== cdpParams?.url ? { ...cdpParams, url: navigateUrl } : cdpParams
    const debuggee = sessionId ? { tabId, sessionId } : { tabId }
    const call = async () => {
      const result = await chrome.debugger.sendCommand(debuggee, method, sendParams)
      return isJsonObject(result) ? result : {}
    }
    try {
      return await call()
    } catch (error) {
      const msg = text(error)
      const shouldRecover = PROTECTED_UI_ERROR.test(msg) || (evict && FOREIGN_FRAME.test(msg))
      if (!shouldRecover || deps.preserveOnDetach(tabId)) throw error
      const mode: EvictMode = evict ? "all" : "autofill-menu"
      let lastMsg = msg
      for (let attempt = 0; attempt < 2; attempt++) {
        deps.log.add("cdp.recover", { tabId, cdp: method, attempt, mode, error: lastMsg })
        const evicted = await evictForeignFrames(tabId, mode)
        if (evicted.removed === 0) throw error
        await sleep(45)
        if (sessionId === undefined && NOT_ATTACHED.test(lastMsg)) {
          await reattach(tabId)
        }
        try {
          return await call()
        } catch (retryError) {
          lastMsg = text(retryError)
          if (sessionId === undefined && NOT_ATTACHED.test(lastMsg)) {
            const attached = await reattach(tabId)
            if (attached.ok) {
              try {
                return await call()
              } catch (postAttachError) {
                lastMsg = text(postAttachError)
                if (!PROTECTED_UI_ERROR.test(lastMsg) && !(evict && FOREIGN_FRAME.test(lastMsg))) throw postAttachError
                continue
              }
            }
            if (!attached.protectedUi) throw retryError
            continue
          }
          if (!PROTECTED_UI_ERROR.test(lastMsg) && !(evict && FOREIGN_FRAME.test(lastMsg))) throw retryError
        }
      }
      throw error
    }
  }

  /**
   * Chrome can report target_closed while the tab still exists. Restore its attachment when Chrome allows it,
   * surgically evicting inline autofill dropdowns (never passkey/auth modals or during a handoff) when Chrome
   * refuses attach on a foreign extension frame, and let the relay reconcile the tab either way.
   */
  const recover = async (tabId: number, reason: string) => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined)
    let result: { ok: true } | { ok: false; protectedUi: boolean } = { ok: false, protectedUi: false }
    if (tab) {
      await sleep(45)
      result = await reattach(tabId)
      if (!result.ok && result.protectedUi && !deps.preserveOnDetach(tabId)) {
        const evicted = await evictForeignFrames(tabId, "autofill-menu")
        if (evicted.removed > 0) {
          await sleep(45)
          result = await reattach(tabId)
        }
      }
    }
    const kept = result.ok
    // Keep tracking & handoff state alive when another extension's popup (e.g. a password manager) blocked reattach or a
    // handoff is actively waiting on the user, so redirects still re-inject and restore the Continue card.
    const preserve = Boolean(tab) && !kept && (result.protectedUi || deps.preserveOnDetach(tabId))
    if (!kept && !preserve) deps.forget(tabId)
    deps.log.add("debugger.recovered", { tabId, ok: kept, ...(preserve ? { preserved: true } : {}) })
    // A new attachment starts with no domains enabled: the relay sets the tab up again when it's told so.
    deps.send({ method: "debugger.detached", params: { tabId, reason, ...(kept ? { reattached: true } : {}) } })
  }

  return { sendCommand, evictForeignFrames, recover }
}
