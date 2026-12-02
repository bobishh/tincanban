import type { Browser, BrowserContextOptions, BrowserType } from "@playwright/test"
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
