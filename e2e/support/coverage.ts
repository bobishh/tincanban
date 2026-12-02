import { test as playwrightTest, type BrowserContext, type LaunchOptions } from "@playwright/test"
import { writeFile } from "node:fs/promises"

export * from "@playwright/test"

const relayOrigin = process.env.TINCANBAN_E2E_IROH_RELAY_ORIGIN
if (!relayOrigin) {
  throw new Error("Start browser tests with npm run test:e2e or scripts/with-test-iroh-relay.mjs")
}
const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"]
const relay = new URL(relayOrigin)
if (relay.origin !== relayOrigin || !loopbackHosts.includes(relay.hostname)) throw new Error("The Iroh test relay must use a loopback origin")

export function irohRelayLaunchOptions(browserName: string, existing: LaunchOptions = {}): LaunchOptions {
  if (browserName !== "chromium") return existing
  return { ...existing, args: [...(existing.args ?? []), "--disable-features=LocalNetworkAccessChecks"] }
}

export async function configureTestRelay(context: BrowserContext) {
  await context.addInitScript(({ origin, hosts }) => {
    if (window === window.top && hosts.includes(location.hostname)) {
      const key = "tincanban.browser-relay.v1"
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ mode: "custom", urls: [origin] }))
    }
  }, { origin: relay.origin, hosts: loopbackHosts })
}

const base = playwrightTest.extend({
  launchOptions: [async ({ browserName, launchOptions }, use) => {
    await use(irohRelayLaunchOptions(browserName, launchOptions))
  }, { scope: "worker" }],
  browser: [async ({ browser }, use) => {
    const newContext = browser.newContext
    browser.newContext = async options => {
      const context = await newContext.call(browser, options)
      await configureTestRelay(context)
      return context
    }
    try { await use(browser) }
    finally { browser.newContext = newContext }
  }, { scope: "worker" }],
})

// Opt-in collection changes timing. Keep performance benchmarks uninstrumented.
export const test = process.env.TINCANBAN_E2E_COVERAGE === "1" ? base.extend<{ sourceCoverage: void }>({
  sourceCoverage: [async ({ page, browserName }, use, info) => {
    if (browserName !== "chromium" || info.file.endsWith("card-move-performance.spec.ts") || info.file.endsWith("card-drop-zone.spec.ts") || info.file.endsWith("chat-open-performance.spec.ts")) {
      await use()
      return
    }
    const captured: Awaited<ReturnType<typeof page.coverage.stopJSCoverage>> = []
    const goto = page.goto.bind(page)
    const reload = page.reload.bind(page)
    // Retain counters before old execution contexts disappear. Chrome can report
    // only the latest instance of a module after reload despite resetOnNavigation=false.
    const checkpoint = async () => {
      captured.push(...await page.coverage.stopJSCoverage())
      await page.coverage.startJSCoverage({ resetOnNavigation: false })
    }
    await page.coverage.startJSCoverage({ resetOnNavigation: false })
    page.goto = async (...args) => { await checkpoint(); return goto(...args) }
    page.reload = async (...args) => { await checkpoint(); return reload(...args) }
    await use()
    page.goto = goto
    page.reload = reload
    const unavailable = page.isClosed() ? "Fixture page closed before collection" : undefined
    if (!unavailable) captured.push(...await page.coverage.stopJSCoverage())
    const entries = captured.filter(entry => {
      const path = new URL(entry.url).pathname
      return path.startsWith("/src/") && !path.startsWith("/src/vendor/")
    })
    const path = info.outputPath("source-coverage.json")
    await writeFile(path, JSON.stringify({ title: info.titlePath.join(" > "), status: info.status, unavailable, entries }))
    await info.attach("source-coverage", { path, contentType: "application/json" })
  }, { auto: true }],
}) : base
