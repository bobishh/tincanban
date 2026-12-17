import { checkpointReads, traceCheckpointReads } from "./support/checkpointReads"
import { writeFile } from "node:fs/promises"
import { expect, test } from "./support/coverage"
import { populatedBoard } from "./support/detailedBoard"

test.use({ trace: "off" })

type QuietWindow = {
  quietObserver: PerformanceObserver
  quietReceive: { stopped: boolean; repeats: number; deliveries: number[]; errors: string[]; paints: number[]; events: number[];
    version: number; eventDetails: unknown[]; finished: Promise<void> }
}

test("Given a committed peer snapshot and an unsaved card, when duplicate signed frames arrive during Body typing, then history is not replayed and input stays responsive", async ({ page }, info) => {
  await traceCheckpointReads(page)
  test.setTimeout(120_000)
  await populatedBoard(page)
  await page.evaluate(async () => {
    const { pendingOwnerEdit } = await import("/e2e/support/causalPeer.ts")
    const quietPacket = await pendingOwnerEdit("Quiet peer edit")
    await quietPacket.deliver()
    await (await import("/src/test/stateFixture.ts")).reconcile()
    Object.assign(window, { quietPacket })
  })
  await page.getByRole("button", { name: "Add item to To do", exact: true }).click()
  const form = page.getByRole("dialog", { name: "Item details", exact: true })
  const body = form.getByLabel("Body", { exact: true })
  await body.focus()
  const session = await page.context().newCDPSession(page)
  await session.send("Emulation.setCPUThrottlingRate", { rate: 4 })
  const before = await checkpointReads(page)
  await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const packet = (window as unknown as { quietPacket: { id: string; deliver(): Promise<void> } }).quietPacket
    const state = { stopped: false, repeats: 0, deliveries: [] as number[], errors: [] as string[], paints: [] as number[], events: [] as number[],
      eventDetails: [] as Array<{ name: string; startTime: number; duration: number; processingStart: number; processingEnd: number }>,
      version: app.docVersion.value, finished: Promise.resolve() }
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries() as PerformanceEventTiming[]) {
        if (entry.interactionId && ["keydown", "keyup"].includes(entry.name)) {
          state.events.push(entry.duration)
          state.eventDetails.push({ name: entry.name, startTime: entry.startTime, duration: entry.duration,
            processingStart: entry.processingStart, processingEnd: entry.processingEnd })
        }
      }
    })
    observer.observe({ type: "event", durationThreshold: 16 })
    const dialog = document.querySelector('[role="dialog"][aria-label="Item details"]')!
    dialog.addEventListener("input", () => {
      const started = performance.now()
      state.repeats = state.deliveries.length
      requestAnimationFrame(() => requestAnimationFrame(() => state.paints.push(performance.now() - started)))
    })
    const receive = async () => {
      while (!state.stopped) {
        try {
          const started = performance.now()
          await packet.deliver()
          state.deliveries.push(performance.now() - started)
        } catch (cause) { state.errors.push(String(cause)); break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    }
    dialog.addEventListener("input", () => { state.finished = receive() }, { once: true })
    Object.assign(window, { quietReceive: state, quietObserver: observer })
  })
  // Keep typing at the same rate until six ACKs fall between real input events.
  let text = ""
  do {
    const chunk = text ? " Still typing." : "Draft stays responsive while identical peer packets arrive."
    await body.pressSequentially(chunk, { delay: 25 })
    text += chunk
  } while (await page.evaluate(() => {
    const { repeats, errors } = (window as unknown as QuietWindow).quietReceive
    return repeats < 6 && !errors.length
  }))
  await expect(body).toHaveValue(text)
  const measured = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const { quietReceive: state, quietObserver } = window as unknown as QuietWindow
    state.stopped = true
    await state.finished
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    quietObserver.disconnect()
    return { repeats: state.repeats, deliveries: state.deliveries, errors: state.errors, paints: state.paints, events: state.events, eventDetails: state.eventDetails,
      unchangedVersion: state.version === app.docVersion.value }
  })
  await session.send("Emulation.setCPUThrottlingRate", { rate: 1 })
  await writeFile(info.outputPath("quiet-peer-measurement.json"), JSON.stringify(measured, null, 2))
  expect(measured.errors).toEqual([])
  expect(measured.repeats).toBeGreaterThan(5)
  expect(await checkpointReads(page)).toEqual(before)
  expect(measured.unchangedVersion).toBe(true)
  expect(measured.paints).toHaveLength(text.length)
  expect(Math.max(...measured.paints)).toBeLessThan(200)
  expect(Math.max(0, ...measured.events)).toBeLessThan(200)

  const rejected = await page.evaluate(async () => {
    const packet = (window as unknown as { quietPacket: { deliver(mode?: "forged"): Promise<void> } }).quietPacket
    try { await packet.deliver("forged"); return false }
    catch {
      await packet.deliver()
      return true
    }
  })
  expect(rejected).toBe(true)
  await expect(body).toHaveValue(text)
  await expect(form).toBeVisible()
  await page.screenshot({ path: info.outputPath("quiet-peer-unsaved-body.png") })
})
