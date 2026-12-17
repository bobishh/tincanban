import "./workspaceWorkerHost"
import { createApp, type Component } from "vue"
import "./vendor/site-foundation.css"
import "./styles/design-system/tokens.css"
import "./styles/design-system/reset.css"
import "./styles/design-system/typography.css"
import "./styles/design-system/reading-fonts.css"
import "./styles/design-system/controls.css"
import "./styles/design-system/layout.css"
import "./styles/design-system/chrome.css"
import "./styles/design-system/icons.css"
import "../public/assets/primitive.css"
import "./style.css"
import { beginReleaseMonitor } from "./release/runtimeRelease"
import { captureIdentityBrowserSignInReturn } from "./app/identityBrowserSignIn"
import { publicBoardOrigin } from "./public/publicBoardLink"
import { canonicalizeBoardRoute, hasBoardRouteIdentityHint, isBoardAddressPath, parseBoardRoute, readBoardRouteHint } from "./app/boardRoute"

captureIdentityBrowserSignInReturn({ pathname: window.location.pathname, hash: window.location.hash, storage: window.sessionStorage })

const stopReleaseMonitor = beginReleaseMonitor()
window.addEventListener("pagehide", event => { if (!event.persisted) stopReleaseMonitor() })

const boardRoute = parseBoardRoute(window.location.pathname, window.location.search, window.location.hash)
const hintedPrivateWorkspace = boardRoute ? readBoardRouteHint(boardRoute.boardId) : null
const privateRouteIndexExists = Boolean(hintedPrivateWorkspace) || hasBoardRouteIdentityHint()
if (window.location.pathname === "/service-login") {
  void import("./app/ServiceLoginApp.vue").then(({ default: ServiceLoginApp }) => createApp(ServiceLoginApp as Component).mount("#app"))
} else if (isBoardAddressPath(window.location.pathname) && !boardRoute) {
  mountPublicBoardRoute({ boardId: "", slug: "", search: window.location.search, hash: window.location.hash })
} else if (boardRoute && new URLSearchParams(boardRoute.search).has("rusty") && !hintedPrivateWorkspace) {
  mountPublicBoardRoute(boardRoute)
} else if (boardRoute && !privateRouteIndexExists) {
  mountPublicBoardRoute(boardRoute)
} else if (boardRoute && !hintedPrivateWorkspace) {
  void isPublicBoardRoute(boardRoute).then(isPublic => isPublic ? mountPublicBoardRoute(boardRoute) : mountPrivateApp())
} else {
  mountPrivateApp()
}

function mountPublicBoardRoute(route: NonNullable<typeof boardRoute>) {
  void import("./public/PublicBoardApp.vue").then(({ default: PublicBoardApp }) => createApp(PublicBoardApp as Component, {
    boardId: route.boardId,
    origin: publicBoardOrigin(route.search, import.meta.env.VITE_PUBLIC_BOARD_ORIGIN as string | undefined),
    boardSlug: route.slug,
    canonicalizeBoardRoute: (title: string) => {
      canonicalizeBoardRoute({ pathname: window.location.pathname, search: window.location.search, hash: window.location.hash,
        state: window.history.state, replaceState: (state, pageTitle, url) => window.history.replaceState(state, pageTitle, url) }, route.boardId, title)
    },
  }).mount("#app"))
}

async function isPublicBoardRoute(route: NonNullable<typeof boardRoute>): Promise<boolean> {
  const origin = publicBoardOrigin(route.search, import.meta.env.VITE_PUBLIC_BOARD_ORIGIN as string | undefined)
  if (!origin) return false
  try {
    const response = await fetch(`${origin}/v1/public/boards/${encodeURIComponent(route.boardId)}`, {
      cache: "no-store", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10_000),
    })
    return response.ok
  } catch { return false }
}

function mountPrivateApp() {
  void Promise.all([import("./App.vue"), import("./diagnostics/startupDiagnostics")]).then(([appModule, diagnostics]) => {
    const privateApp = appModule as unknown as { default: Component }
    return diagnostics.beginStartupDiagnostics().then(() => diagnostics.diagnoseStartupStep("mount-ui", () => createApp(privateApp.default).mount("#app")))
      .then(() => {
        void import("./usageAnalytics").then(({ startUsageAnalytics }) => startUsageAnalytics("/app")).catch(() => {})
        const loadFooter = () => { void import("./vendor/berlin-tower.js").catch(() => {}) }
        if (window.requestIdleCallback) window.requestIdleCallback(loadFooter, { timeout: 1500 })
        else window.setTimeout(loadFooter, 0)
      })
  })
}
