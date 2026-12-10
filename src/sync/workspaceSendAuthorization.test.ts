import { beforeAll, expect, it, vi } from "vitest"
import { readFile } from "node:fs/promises"
import * as Automerge from "@automerge/automerge/slim"
import { initializeAutomerge } from "../crdt"
import { liveWorkspaceControl } from "./workspaceSet"
import type { SyncConnection } from "./transport"

beforeAll(async () => {
  const wasm = await readFile("node_modules/@automerge/automerge/dist/automerge.wasm")
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(wasm, { headers: { "content-type": "application/wasm" } })))
  await initializeAutomerge()
})

it("Given a live scope with private control bytes prepared, when access is revoked while its stream opens, then send no bytes", async () => {
  const document = Automerge.from({ id: "workspace", title: "Private board content" })
  const bytes = Automerge.save(document)
  Automerge.free(document)
  let authorized = true, opened!: () => void, resume!: () => void
  const pendingOpen = new Promise<void>(resolve => { opened = resolve })
  const ready = new Promise<void>(resolve => { resume = resolve })
  const send = vi.fn<(bytes: Uint8Array) => Promise<void>>(async () => {})
  const reset = vi.fn(async () => { throw new Error("Cleanup failed") })
  const connection: SyncConnection = {
    openStream: async () => {
      opened()
      await ready
      return { send, closeSend: async () => {}, read: async () => new Uint8Array(), reset }
    },
    acceptStream: () => new Promise(() => {}), close: vi.fn(async () => {}),
  }
  const session = liveWorkspaceControl(connection, "secret", { read: async () => bytes, merge: async () => {}, activate: async () => {},
    readMesh: async () => ({ identityDevicePreferences: { privateMarker: "Do not disclose after revocation" } }),
  }, "workspace", "remote-device", undefined, {
    ensureCurrent: async () => { if (!authorized) throw new Error("Recipient access was revoked") },
  })
  const publishing = session.publish()
  try {
    await pendingOpen
    authorized = false
    resume()
    await expect(publishing).rejects.toThrow("Recipient access was revoked")
    expect(send).not.toHaveBeenCalled()
    expect(reset).toHaveBeenCalledOnce()
  } finally { resume(); await publishing.catch(() => {}); await session.close() }
})

it("Given an older stream without reset, when authorization fails after opening, then end that stream without closing its healthy connection", async () => {
  const document = Automerge.from({ id: "workspace" }), bytes = Automerge.save(document)
  Automerge.free(document)
  let authorized = true
  const send = vi.fn(async () => {}), closeSend = vi.fn(async () => {}), close = vi.fn(async () => {})
  const connection: SyncConnection = { openStream: async () => {
    authorized = false
    return { send, closeSend, read: async () => new Uint8Array() }
  }, acceptStream: () => new Promise(() => {}), close }
  const session = liveWorkspaceControl(connection, "secret", { read: async () => bytes, merge: async () => {}, activate: async () => {} },
    "workspace", "remote-device", undefined, { ensureCurrent: async () => {
      if (!authorized) throw new Error("Recipient access was revoked")
    } })
  try {
    await expect(session.publish()).rejects.toThrow("Recipient access was revoked")
    expect(send).not.toHaveBeenCalled()
    expect(closeSend).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
  } finally { await session.close() }
})
