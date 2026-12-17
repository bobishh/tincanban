import { checkpointReads, traceCheckpointReads } from "./support/checkpointReads"
import { writeFile } from "node:fs/promises"
import { expect, test } from "./support/coverage"
import { populatedBoard } from "./support/detailedBoard"

test.use({ trace: "off" })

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
    const state = { stopped: false, repeats: 0, errors: [] as string[], paints: [] as number[], events: [] as number[],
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
    document.querySelector('[role="dialog"][aria-label="Item details"]')!.addEventListener("input", () => {
      const started = performance.now()
      requestAnimationFrame(() => requestAnimationFrame(() => state.paints.push(performance.now() - started)))
    })
    state.finished = (async () => {
      while (!state.stopped) {
        try {
          await packet.deliver()
          state.repeats++
        } catch (cause) { state.errors.push(String(cause)); break }
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    })()
    Object.assign(window, { quietReceive: state, quietObserver: observer })
  })
  const text = "Draft stays responsive while identical peer packets arrive."
  await body.pressSequentially(text, { delay: 25 })
  await expect(body).toHaveValue(text)
  const measured = await page.evaluate(async () => {
    const app = (await import("/src/test/stateFixture.ts")).useTincanban()
    const state = (window as unknown as { quietReceive: { stopped: boolean; repeats: number; errors: string[]; paints: number[]; events: number[];
      version: number; eventDetails: unknown[]; finished: Promise<void> } }).quietReceive
    state.stopped = true
    await state.finished
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    ;(window as unknown as { quietObserver: PerformanceObserver }).quietObserver.disconnect()
    return { repeats: state.repeats, errors: state.errors, paints: state.paints, events: state.events, eventDetails: state.eventDetails,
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
