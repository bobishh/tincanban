import type { Page, Request } from "@playwright/test"

const policy = /\/tincanban_browser_policy_bg(?:-[\w-]+)?\.wasm$/
const automerge = /\/automerge(?:-[\w-]+)?\.wasm$/

// Vite also serves JavaScript URL modules at *.wasm?import&url in dev.
function downloads(request: Request, asset: RegExp) {
  return request.resourceType() !== "script" && asset.test(new URL(request.url()).pathname)
}

export const downloadsPolicy = (request: Request) => downloads(request, policy)
export const downloadsAutomerge = (request: Request) => downloads(request, automerge)

export async function withPendingPolicy(page: Page, navigate: () => Promise<unknown>,
  check: () => Promise<void>, outcome: "continue" | "abort" = "continue") {
  const gate = Promise.withResolvers<void>()
  await page.route(url => policy.test(url.pathname), async route => {
    if (!downloadsPolicy(route.request())) return route.continue()
    await gate.promise
    return outcome === "abort" ? route.abort("failed") : route.continue()
  })
  try {
    await Promise.all([page.waitForRequest(downloadsPolicy), navigate()])
    await check()
  } finally { gate.resolve() }
}
