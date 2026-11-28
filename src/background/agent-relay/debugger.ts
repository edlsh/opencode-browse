import { isJsonObject, type JsonObject } from "../../agent-relay/protocol"
import { DebuggerHub } from "../debugger-hub"
import { number, sleep, string, text, type AgentRelayLog } from "./wire"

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

const PROTECTED_UI_ERROR = /cannot access a chrome-extension:\/\/ url of different extension/i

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

  const sendCommand = async (params: JsonObject | undefined): Promise<JsonObject> => {
    const tabId = number(params, "tabId")
    const method = string(params, "method")
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined
    const cdpParams = isJsonObject(params?.params) ? params.params : undefined
    const navigateUrl = method === "Page.navigate" && typeof cdpParams?.url === "string" ? aboutBlankNavigation(cdpParams.url) : undefined
    const sendParams = navigateUrl !== undefined && navigateUrl !== cdpParams?.url ? { ...cdpParams, url: navigateUrl } : cdpParams
    const debuggee = sessionId ? { tabId, sessionId } : { tabId }
    // Let the relay report Chrome's refusal so the user can finish in the tab.
    const result = await chrome.debugger.sendCommand(debuggee, method, sendParams)
    return isJsonObject(result) ? result : {}
  }

  /**
   * Chrome can report target_closed while the tab still exists. Restore its attachment when Chrome allows it
   * and let the relay reconcile the tab either way.
   */
  const recover = async (tabId: number, reason: string) => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined)
    let result: { ok: true } | { ok: false; protectedUi: boolean } = { ok: false, protectedUi: false }
    if (tab) {
      await sleep(45)
      result = await reattach(tabId)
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

  return { sendCommand, recover }
}
