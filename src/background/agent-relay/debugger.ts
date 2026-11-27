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

export function createRelayDebugger(deps: {
  readonly log: AgentRelayLog
  readonly relayTabs: Set<number>
  readonly notify: () => void
  readonly forget: (tabId: number) => void
  readonly send: (message: JsonObject) => void
}) {
  /** Re-attaches the relay to a tab whose debugger dropped; true when it is attached again. */
  const reattach = (tabId: number) =>
    DebuggerHub.attach(tabId).then(
      () => {
        // A new attachment starts without the relay's focus emulation, which keeps a background tab from throttling.
        void chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined)
        if (!deps.relayTabs.has(tabId)) {
          deps.relayTabs.add(tabId)
          deps.notify()
        }
        return true
      },
      (error: unknown) => {
        deps.log.add("reattach.error", { tabId, error: text(error) })
        return false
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
    let kept = false
    if (tab) {
      await sleep(45)
      kept = await reattach(tabId)
    }
    if (!kept) deps.forget(tabId)
    deps.log.add("debugger.recovered", { tabId, ok: kept })
    // A new attachment starts with no domains enabled: the relay sets the tab up again when it's told so.
    deps.send({ method: "debugger.detached", params: { tabId, reason, ...(kept ? { reattached: true } : {}) } })
  }

  return { sendCommand, recover }
}
