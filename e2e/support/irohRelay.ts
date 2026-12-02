import type { Browser, BrowserContextOptions, BrowserType, PlaywrightWorkerArgs } from "@playwright/test"
import { configureTestRelay, irohRelayLaunchOptions } from "./coverage"
export { test as relayTest } from "./coverage"

export async function newRelayContext(browser: Browser, options?: BrowserContextOptions) {
  const context = await browser.newContext(options)
  await configureTestRelay(context)
  return context
}

export function launchRelayBrowser(type: BrowserType) {
  return type.launch(irohRelayLaunchOptions(type.name()))
}

export async function launchRelayPhone(playwright: PlaywrightWorkerArgs["playwright"]) {
  const name = process.env.IDENTITY_E2E_PHONE_BROWSER ?? (process.platform === "darwin" ? "webkit" : "chromium")
  if (name !== "chromium" && name !== "webkit") throw new Error("IDENTITY_E2E_PHONE_BROWSER must be chromium or webkit")
  const browser = await launchRelayBrowser(playwright[name])
  try {
    const context = await newRelayContext(browser, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    return { browser, context, name }
  } catch (error) {
    await browser.close()
    throw error
  }
}
