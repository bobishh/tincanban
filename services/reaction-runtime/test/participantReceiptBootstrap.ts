import { after } from "node:test"

const channels = new Set<BroadcastChannel>()
const OriginalBroadcastChannel = globalThis.BroadcastChannel
globalThis.BroadcastChannel = class extends OriginalBroadcastChannel {
  constructor(name: string) { super(name); channels.add(this) }
  override close() { channels.delete(this); super.close() }
}
after(() => {
  for (const channel of channels) channel.close()
  globalThis.BroadcastChannel = OriginalBroadcastChannel
})
await import("./participantReceipt.native")
