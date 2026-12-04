import assert from "node:assert/strict"
import { test } from "node:test"
import { findUiSurfaces, uiSurfaceRegressions } from "./check-ui-surfaces.mjs"

test("Vue templates count a new window, popup and disclosure but ignore ordinary controls and comments", () => {
  const source = `<script setup lang="ts">
import NewWindow from "./SpatialWindow.vue"
</script>
<template>
  <!-- <dialog> -->
  <NewWindow title="Preview" />
  <div popover id="choices" />
  <button popovertarget="choices">Choose</button>
  <details><summary>More</summary></details>
  <select><option>Choice</option></select>
</template>
<style>.button[aria-expanded="true"] { color: red }</style>`
  assert.deepEqual(findUiSurfaces("Test.vue", source).map(({ kind, line }) => [kind, line]), [
    ["window", 6], ["popup", 7], ["popup trigger", 8], ["disclosure", 9],
  ])
})

test("render functions and dynamically loaded window components are covered", () => {
  const source = `<script setup lang="ts">
const EditWindow = defineAsyncComponent(() => import("./SpatialWindow.vue"))
const Inline = () => h("section", { role: "alertdialog" })
window.open("about:blank")
</script>
<template>
  <component :is="inline ? 'div' : EditWindow" />
</template>`
  assert.deepEqual(findUiSurfaces("Test.vue", source).map(surface => surface.kind).sort(), [
    "browser popup", "window", "window",
  ])
})

test("standalone HTML covers inline browser popups and authored popovers", () => {
  const source = `<!doctype html>
<html><body>
<script>globalThis["open"]("about:blank")</script>
<div popover id="choices"></div>
</body></html>`
  assert.deepEqual(findUiSurfaces("index.html", source), [
    { kind: "browser popup", line: 3 }, { kind: "popup", line: 4 },
  ])
})

test("the checked-in allowance permits existing surfaces and removals, but additions identify the file and lines", () => {
  const file = "src/components/CardContentLayout.vue"
  const first = "<template>\n<button :aria-expanded='layoutOpen'>Edit layout</button>\n</template>"
  assert.deepEqual(uiSurfaceRegressions(file, findUiSurfaces(file, first)), [])
  assert.deepEqual(uiSurfaceRegressions(file, []), [])
  const extra = first.replace("</template>", "<button :aria-expanded='open'>Extra</button>\n</template>")
  assert.deepEqual(uiSurfaceRegressions(file, findUiSurfaces(file, extra)), [
    `${file}:2,3 disclosure count 2 exceeds 1`,
  ])
  const deviceFile = "src/components/MemberDeviceAccess.vue"
  const deviceDisclosure = "<template>\n<details><summary>Device access</summary></details>\n</template>"
  assert.deepEqual(uiSurfaceRegressions(deviceFile, findUiSurfaces(deviceFile, deviceDisclosure)), [
    `${deviceFile}:2 disclosure count 1 exceeds 0`,
  ])
})
