import "./workspaceWorkerHost"
import { readFileSync } from "node:fs"
import "fake-indexeddb/auto"
import { initializePolicyBrowserRuntime } from "./iroh"
import { installPairingCodec } from "@meta-uber/mesh-pairing"
import { installMeshRustRuntime } from "@meta-uber/mesh-replication/runtime"
import {
  initSync,
  WasmAutomergeSyncEngine,
  WasmAutomergeDeviceSyncFlow,
  WasmMeshBatchDeliveryFlow,
  WasmDeviceRouteCatalog,
  WasmRelayDialPolicy,
  WasmMeshLifecycleState,
  WasmPairingCodec,
  WasmStateCore,
} from "./vendor/browser-policy/tincanban_browser_policy.js"

const locks = new Map<string, Promise<unknown>>()
type TestLockCallback = (lock: { name: string; mode: "exclusive" } | null) => unknown
Object.defineProperty(navigator, "locks", { configurable: true, value: {
  async request(name: string, options: { ifAvailable?: boolean } | TestLockCallback, callback?: TestLockCallback) {
    const operation = typeof options === "function" ? options : callback!
    const pending = locks.get(name)
    if (pending && typeof options !== "function" && options.ifAvailable) return operation(null)
    const current = Promise.resolve(pending).catch(() => undefined).then(() => operation({ name, mode: "exclusive" }))
    locks.set(name, current)
    try { return await current }
    finally { if (locks.get(name) === current) locks.delete(name) }
  },
} })

const wasm = readFileSync(new URL("./vendor/browser-policy/tincanban_browser_policy_bg.wasm", import.meta.url))
initSync({ module: wasm })

installMeshRustRuntime({
  state: WasmStateCore,
  createDeviceRouteCatalog: () => new WasmDeviceRouteCatalog(),
  createAutomergeSyncEngine: (localDeviceId, maximumFrameBytes) =>
    new WasmAutomergeSyncEngine(localDeviceId, maximumFrameBytes),
  createAutomergeDeviceSyncFlow: (targetDeviceId, documentId, maximumRounds) =>
    new WasmAutomergeDeviceSyncFlow(targetDeviceId, documentId, maximumRounds),
  decodeAutomergeDeviceSyncRequest: (request, expectedRemoteDeviceId) =>
    WasmAutomergeDeviceSyncFlow.decodeIncomingRequest(request, expectedRemoteDeviceId),
  encodeAutomergeDeviceSyncResponse: (batchId, ack, frame) =>
    WasmAutomergeDeviceSyncFlow.encodeResponse(batchId, ack, frame),
  createBatchDeliveryFlow: (targetDeviceId, routeInstanceIds, fallbackDelayMs, retryDelaysMs) =>
    new WasmMeshBatchDeliveryFlow(targetDeviceId, routeInstanceIds, fallbackDelayMs, retryDelaysMs),
  createRelayDialPolicy: () => new WasmRelayDialPolicy(),
  createMeshLifecycleState: () => new WasmMeshLifecycleState(),
})

installPairingCodec(new WasmPairingCodec())

await initializePolicyBrowserRuntime()
