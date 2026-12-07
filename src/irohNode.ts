import type { IrohNode, IrohBrowserNodeOptions } from "./iroh"
import type { GossipStateMachine } from "@meta-uber/mesh-replication"
import { isMeshDialNetworkFailure } from "@meta-uber/mesh-runtime"
import type { IrohConnection } from "@meta-uber/mesh-transport"
import { browserRelayUrls } from "./browserRelaySettings"
import { diagnoseStartupStep } from "./sync/startupDiagnostics"

export async function startIrohBrowserNode(secret?: Uint8Array, options: IrohBrowserNodeOptions = {}): Promise<IrohNode> {
  const { default: transportInit, BrowserNode, WasmGossipEngine, setBrowserTransportDebugLogging } =
    await diagnoseStartupStep("transport-module", () => import("@meta-uber/mesh-transport/transport-wasm"))
  const detail = { bytes: 0 }
  await diagnoseStartupStep("transport-wasm", async () => {
    const wasm = await transportInit()
    detail.bytes = wasm.memory.buffer.byteLength
  }, detail)
  setBrowserTransportDebugLogging(options.verboseTransportLogging === true)
  const node = await diagnoseStartupStep("transport-node", () => BrowserNode.start(secret, browserRelayUrls()))
  return {
    endpointId: node.endpointId,
    createGossipEngine: () => new WasmGossipEngine(node.endpointId) as GossipStateMachine,
    dial: limitUnavailableDials(endpoint => node.dial(endpoint)),
    dialWebRtc: limitUnavailableDials(endpoint => node.dialWebRtc(endpoint)),
    dialRelay: limitUnavailableDials(endpoint => node.dialRelay(endpoint)),
    accept: () => node.accept(),
    close: reason => node.close(reason),
  }
}

const unavailableEndpointCooldownMs = 30_000
const unavailableEndpointLimit = 256

function limitUnavailableDials(connect: (endpoint: string) => Promise<IrohConnection>) {
  const pending = new Map<string, Promise<IrohConnection>>()
  const unavailable = new Map<string, { error: unknown; retryAt: number }>()

  return async (endpoint: string): Promise<IrohConnection> => {
    // Workspaces authenticate independently. Share the failure of a pending
    // dial, while successful callers still receive separate connections.
    let active = pending.get(endpoint)
    while (active) {
      await active.catch(() => {})
      active = pending.get(endpoint)
    }
    const previous = unavailable.get(endpoint)
    if (previous && Date.now() < previous.retryAt) throw previous.error
    unavailable.delete(endpoint)
    const attempt = Promise.resolve().then(() => connect(endpoint))
    pending.set(endpoint, attempt)
    try { return await attempt }
    catch (error) {
      if (isMeshDialNetworkFailure(error)) {
        unavailable.set(endpoint, { error, retryAt: Date.now() + unavailableEndpointCooldownMs })
        if (unavailable.size > unavailableEndpointLimit) unavailable.delete(unavailable.keys().next().value!)
      }
      throw error
    } finally { pending.delete(endpoint) }
  }
}
