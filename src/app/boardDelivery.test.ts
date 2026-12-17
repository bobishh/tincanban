import { effectScope, reactive, nextTick } from "vue"
import { expect, it, vi } from "vitest"
import type { ChatChange } from "../chat/service"
import { DeviceSyncController } from "./peer/deviceSyncController"
import { deliverIndependent, startSharedBoardDelivery, type BoardDeliveryIntent } from "./boardDelivery"

const chat = vi.hoisted(() => ({ listeners: new Set<(event: ChatChange) => void>() }))
vi.mock("../chat/service", () => ({
  subscribeChat: (listener: (event: ChatChange) => void) => {
    chat.listeners.add(listener)
    return () => { chat.listeners.delete(listener) }
  },
}))

it("Given direct mesh is not installed, when a board changes or is selected, then Rusty still receives that board and mesh is not started", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  const ensure = vi.spyOn(controller as unknown as { ensureWorkspaceConnection: () => Promise<unknown> }, "ensureWorkspaceConnection")
  const sync = controller.api()
  const rusty = vi.fn<(intent: BoardDeliveryIntent) => void>()
  const reported: unknown[] = []
  const listeners: Array<(workspaceId?: string) => void> = []
  const active = reactive({ id: "board-a" })
  const scope = effectScope()
  let stop = () => {}
  try {
    scope.run(() => {
      stop = startSharedBoardDelivery({
        subscribeLocalChanges: listener => { listeners.push(listener); return () => {} },
        activeWorkspaceId: () => active.id,
        deliver: intent => deliverIndependent([
          () => sync.deliverBoard(intent),
          () => { throw new Error("mesh consumer failed") },
          () => rusty(intent),
        ], cause => { reported.push(cause) }),
        deliverChat: sync.deliverChat,
        onDeliveryError: cause => { reported.push(cause) },
        deliverChatContent: workspaceId => rusty({ workspaceId, changed: true }),
        deliverUnknown: () => deliverIndependent([
          () => sync.deliverUnknownBoard(),
          () => rusty({ workspaceId: "unknown", changed: true }),
        ], cause => { reported.push(cause) }),
      })
    })
    expect(typeof sync.deliverBoard).toBe("function")
    listeners[0]!("board-a")
    expect(rusty).toHaveBeenCalledWith({ workspaceId: "board-a", changed: true })
    expect(ensure).not.toHaveBeenCalled()
    expect(reported.some(cause => cause instanceof Error && cause.message === "mesh consumer failed")).toBe(true)
    active.id = "board-b"
    await nextTick()
    expect(rusty).toHaveBeenCalledWith({ workspaceId: "board-b", changed: false })
    for (const listener of chat.listeners) listener({ workspaceId: "board-a", added: [], remote: false, history: false, contentChanged: false })
    expect(rusty).not.toHaveBeenCalledWith({ workspaceId: "board-a", changed: false })
    const beforeTyping = rusty.mock.calls.length
    for (const listener of chat.listeners) listener({ workspaceId: "board-a", added: [], remote: false, history: false, contentChanged: false })
    expect(rusty).toHaveBeenCalledTimes(beforeTyping)
    for (const listener of chat.listeners) listener({ workspaceId: "board-c", added: [], remote: false, history: false })
    expect(rusty).toHaveBeenCalledWith({ workspaceId: "board-c", changed: true })
    listeners[0]!()
    expect(rusty).toHaveBeenCalledWith({ workspaceId: "unknown", changed: true })
  } finally { stop(); scope.stop() }
})

it("Given an installed board route, when local chat typing changes, then only its peers receive the transient update", () => {
  const deliverChat = vi.fn()
  const deliverChatContent = vi.fn()
  const deliver = vi.fn()
  const deliverUnknown = vi.fn()
  const scope = effectScope()
  const stop = scope.run(() => startSharedBoardDelivery({
    subscribeLocalChanges: () => () => {},
    activeWorkspaceId: () => "board-a",
    deliver,
    deliverUnknown,
    deliverChat,
    onDeliveryError: () => {},
    deliverChatContent,
  }))!
  try {
    const change: ChatChange = { workspaceId: "board-a", added: [], remote: false, history: false, contentChanged: false }
    for (const listener of chat.listeners) listener(change)
    expect(deliverChat).toHaveBeenCalledExactlyOnceWith("board-a")

    for (const listener of chat.listeners) listener({ ...change, remote: true })
    expect(deliverChat).toHaveBeenCalledTimes(1)
    expect(deliverChatContent).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()
    expect(deliverUnknown).not.toHaveBeenCalled()
  } finally { stop(); scope.stop() }
})

it("Given an installed workspace, when a user changes a card or selects a board, then the live session receives both", async () => {
  const controller = new DeviceSyncController({ origin: () => "http://localhost" })
  const journal = vi.fn(async () => {})
  const control = vi.fn(async () => {})
  Object.assign(controller, { liveSession: { deliverBoard: journal, publishWorkspace: control } })

  const localBoardEdit = { workspaceId: "board-a", changed: true }
  const selection = { workspaceId: "board-b", changed: false }
  const sync = controller.api()
  await sync.deliverBoard(localBoardEdit)
  await sync.deliverBoard(selection)

  expect(journal.mock.calls).toEqual([["board-a"], ["board-b"]])
  expect(control).not.toHaveBeenCalled()
})

it("Given chat delivery fails offline, when a local chat event arrives, then report the failure without an unhandled rejection", async () => {
  const error = new Error("No active workspace peer session")
  const rustyError = new Error("Rusty delivery failed")
  const reported = vi.fn()
  const scope = effectScope()
  const stop = scope.run(() => startSharedBoardDelivery({
    subscribeLocalChanges: () => () => {}, activeWorkspaceId: () => "board-a", deliver: () => {}, deliverUnknown: () => {},
    deliverChat: async () => { throw error }, deliverChatContent: async () => { throw rustyError }, onDeliveryError: reported,
  }))!
  try {
    for (const listener of chat.listeners) listener({ workspaceId: "board-a", added: [], remote: false, history: false })
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith(error))
    expect(reported).toHaveBeenCalledWith(rustyError)
  } finally { stop(); scope.stop() }
})
