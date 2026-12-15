import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { parse } from "vue/compiler-sfc"

// Reviewed declaration limits per source file. Each kind has its own limit.
const limits = {
  "src/App.vue": { disclosure: 1, window: 1 },
  "src/app/syncDialogStatus.ts": { window: 1 },
  "src/components/AutomationConnectionDialog.vue": { window: 1 },
  "src/components/AvatarCropDialog.vue": { window: 1 },
  "src/components/CardContentLayout.vue": { disclosure: 1 },
  "src/components/ColumnDialog.vue": { window: 1 },
  "src/components/DeviceRemovalControl.vue": { window: 1 },
  "src/components/DialogWindow.vue": { window: 1 },
  "src/components/IdentityPortalEnrollmentDialog.vue": { window: 1 },
  "src/components/ItemDetailDialog.vue": { window: 1 },
  "src/components/ItemDocuments.vue": { window: 1 },
  "src/components/ItemFormDialog.vue": { window: 1 },
  "src/components/LazyDialogFailure.vue": { window: 1 },
  "src/components/MobileDrawer.vue": { window: 1 },
  "src/components/MoveItemDialog.vue": { window: 1 },
  "src/components/MyDeviceRemovalControl.vue": { window: 2 },
  "src/components/ObjectConversationLayer.vue": { window: 1, popup: 1 },
  "src/components/RustyStatusDialog.vue": { window: 1 },
  "src/components/RustyPanel.vue": { disclosure: 1 },
  "src/components/SchemaEditorDialog.vue": { window: 1 },
  "src/components/SpatialWindow.vue": { window: 1 },
  "src/components/SyncDialog.vue": { window: 1, disclosure: 1 },
  "src/components/WorkspaceChat.vue": { window: 1, popup: 1, "popup trigger": 1 },
  "src/components/WorkspacesDialog.vue": { window: 1 },
  "src/components/schema-editor/SchemaPreviewDialog.vue": { window: 1 },
}

const windowModule = /(?:^|\/)(?:DialogWindow|SpatialWindow)\.vue$/
const browserObjects = new Set(["globalThis", "self", "window"])
const browserDialogs = new Set(["alert", "confirm", "prompt"])
const templateNode = { element: 1, attribute: 6, directive: 7 }

function visitScript(node, visit) {
  visit(node)
  ts.forEachChild(node, child => visitScript(child, visit))
}

function visitTemplate(node, visit) {
  if (node.type === templateNode.element) visit(node)
  if (Array.isArray(node.children)) node.children.forEach(child => visitTemplate(child, visit))
}

function browserPopup(expression) {
  if (ts.isIdentifier(expression)) return browserDialogs.has(expression.text)
  const receiver = ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)
    ? expression.expression : undefined
  const method = ts.isPropertyAccessExpression(expression) ? expression.name.text
    : ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)
      ? expression.argumentExpression.text : undefined
  return method === "showModal" || method === "showPopover" ||
    (receiver && ts.isIdentifier(receiver) && browserObjects.has(receiver.text) &&
      (method === "open" || browserDialogs.has(method)))
}

export function findUiSurfaces(file, source) {
  const surfaces = []
  const windowNames = new Set(["DialogWindow", "SpatialWindow"])
  const vue = file.endsWith(".vue") ? parse(source, { filename: file }).descriptor : null
  const html = file.endsWith(".html")
  const template = html ? parse(`<template>${source}</template>`, { filename: file }).descriptor.template?.ast
    : vue?.template?.ast
  const blocks = vue ? [vue.script, vue.scriptSetup].filter(Boolean).map(block => [block.content, block.loc.start.line - 1])
    : html ? [] : [[source, 0]]
  if (html && template) visitTemplate(template, node => {
    if (node.tag === "script") {
      for (const child of node.children) blocks.push([child.loc.source, child.loc.start.line - 1])
    }
  })
  const scripts = blocks.map(([content, offset]) => ({
    ast: ts.createSourceFile(file.replace(/\.vue$/, ".ts"), content, ts.ScriptTarget.Latest, true), offset,
  }))

  for (const { ast } of scripts) {
    visitScript(ast, node => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
          windowModule.test(node.moduleSpecifier.text) && node.importClause?.name) {
        windowNames.add(node.importClause.name.text)
      }
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return
      visitScript(node.initializer, child => {
        if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword &&
            child.arguments[0] && ts.isStringLiteral(child.arguments[0]) && windowModule.test(child.arguments[0].text)) {
          windowNames.add(node.name.text)
        }
      })
    })
  }
  const normalize = name => name.replaceAll("-", "").toLowerCase()
  const aliases = new Set([...windowNames].map(normalize))
  const isWindow = name => aliases.has(normalize(name))

  function record(tag, attributes, line) {
    const add = kind => surfaces.push({ kind, line })
    const role = attributes.get("role")
    const dynamicWindow = tag === "component" && (attributes.get("is") ?? "").split(/[^\w-]+/).some(isWindow)
    const popupTrigger = attributes.has("popovertarget") || attributes.has("aria-haspopup")
    if (tag === "dialog" || role === "dialog" || role === "alertdialog" || isWindow(tag) || dynamicWindow) add("window")
    if (attributes.has("popover") || role === "menu" || role === "listbox") add("popup")
    if (popupTrigger) add("popup trigger")
    if (tag === "details" || (!popupTrigger && attributes.has("aria-expanded"))) add("disclosure")
  }

  if (template) visitTemplate(template, node => {
    const attributes = new Map()
    for (const prop of node.props) {
      if (prop.type === templateNode.attribute) attributes.set(prop.name, prop.value?.content)
      if (prop.type === templateNode.directive && prop.name === "bind" && prop.arg?.isStatic) {
        attributes.set(prop.arg.content, prop.exp?.content?.replace(/^['"]|['"]$/g, ""))
      }
    }
    record(node.tag, attributes, node.loc.start.line)
  })

  for (const { ast, offset } of scripts) {
    visitScript(ast, node => {
      if (!ts.isCallExpression(node)) return
      const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 + offset
      if (browserPopup(node.expression)) surfaces.push({ kind: "browser popup", line })
      if (!ts.isIdentifier(node.expression) || !["h", "createVNode"].includes(node.expression.text)) return
      const [tag, props] = node.arguments
      if (!tag || (!ts.isIdentifier(tag) && !ts.isStringLiteralLike(tag))) return
      const attributes = new Map()
      if (props && ts.isObjectLiteralExpression(props)) {
        for (const prop of props.properties) {
          if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
            attributes.set(prop.name.text, ts.isStringLiteralLike(prop.initializer) ? prop.initializer.text : undefined)
          }
        }
      }
      record(tag.text, attributes, line)
    })
  }
  return surfaces.sort((left, right) => left.line - right.line)
}

export function uiSurfaceRegressions(file, surfaces) {
  const byKind = Map.groupBy(surfaces, surface => surface.kind)
  return [...byKind].flatMap(([kind, found]) => {
    const limit = limits[file]?.[kind] ?? 0
    return found.length <= limit ? [] : [
      `${file}:${found.map(surface => surface.line).join(",")} ${kind} count ${found.length} exceeds ${limit}`,
    ]
  })
}

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  return (await Promise.all(entries.map(entry => {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === "vendor" ? [] : sourceFiles(file)
    return /\.(?:vue|[cm]?[jt]sx?|html)$/.test(file) && !/\.(?:test|spec|d)\.[jt]sx?$/.test(file) ? [file] : []
  }))).flat()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = (await Promise.all(["src", "public"].map(sourceFiles))).flat().sort()
  files.push("index.html")
  const inventory = await Promise.all(files.map(async file => [file, findUiSurfaces(file, await readFile(file, "utf8"))]))
  if (process.argv.includes("--list")) {
    for (const [file, surfaces] of inventory) {
      for (const surface of surfaces) console.log(`${file}:${surface.line} ${surface.kind}`)
    }
  } else {
    const failures = inventory.flatMap(([file, surfaces]) => uiSurfaceRegressions(file, surfaces))
    if (failures.length) {
      console.error(failures.join("\n"))
      process.exitCode = 1
    } else {
      console.log("UI surface limits passed.")
    }
  }
}
