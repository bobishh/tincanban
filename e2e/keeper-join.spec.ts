import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, type Page } from "./support/coverage"
import { ensureJobSearchWorkspace } from "./support/workspaces"

test.use({ trace: "retain-on-failure" })

function keeper(...args: string[]) {
  const relayUrl = process.env.TINCANBAN_E2E_IROH_RELAY_ORIGIN
  const target = process.env.CARGO_TARGET_DIR ?? "crates/tincanban-keeper/target"
  const binary = process.env.TINCANBAN_KEEPER_BINARY ?? join(target, "debug", process.platform === "win32" ? "tincanban-keeper.exe" : "tincanban-keeper")
  return spawn(binary, args, {
    cwd: process.cwd(), stdio: "pipe",
    env: { ...process.env, ...(relayUrl ? { TINCANBAN_KEEPER_RELAY_URL: relayUrl } : {}) },
  }) as ChildProcessWithoutNullStreams
}

function output(process: ChildProcessWithoutNullStreams, pattern: RegExp, timeoutMs = 60_000) {
  return new Promise<string>((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => finish(new Error(`Keeper output timed out: ${stderr}`)), timeoutMs)
    const onData = (chunk: Buffer) => {
      stdout += String(chunk)
      if (pattern.test(stdout)) finish()
    }
    const onError = (chunk: Buffer) => { stderr += String(chunk) }
    const onExit = (code: number | null) => finish(new Error(`Keeper exited ${code}: ${stderr}`))
    const finish = (error?: Error) => {
      clearTimeout(timer)
      process.stdout.off("data", onData)
      process.stderr.off("data", onError)
      process.off("exit", onExit)
      if (error) reject(error)
      else resolve(stdout)
    }
    process.stdout.on("data", onData)
    process.stderr.on("data", onError)
    process.on("exit", onExit)
  })
}

async function addLead(page: Page, company: string) {
  await page.getByRole("button", { name: /Add lead to/ }).first().click()
  await page.getByLabel("Company *").fill(company)
  await page.getByLabel("Role *").fill("Engineer")
  await page.getByRole("button", { name: "Create item" }).click()
  await expect(page.getByRole("button", { name: `Open ${company} — Engineer`, exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Close detail" }).click()
}

async function inspect(directory: string) {
  const child = keeper("inspect", directory)
  const chunks: Buffer[] = []
  const errors: Buffer[] = []
  child.stdout.on("data", chunk => chunks.push(chunk))
  child.stderr.on("data", chunk => errors.push(chunk))
  const [code] = await once(child, "close")
  if (code !== 0) throw new Error(Buffer.concat(errors).toString())
  return JSON.parse(Buffer.concat(chunks).toString())
}

async function stop(process: ChildProcessWithoutNullStreams | undefined) {
  if (!process || process.exitCode !== null || process.signalCode !== null) return
  const exited = once(process, "exit")
  process.kill("SIGINT")
  await exited
}

async function invite(page: Page) {
  await page.getByRole("button", { name: "Sync", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Device sync" })
  await dialog.getByRole("button", { name: "Add someone" }).click()
  await dialog.getByRole("button", { name: "Generate link" }).click()
  return { dialog, url: await dialog.getByLabel("Pairing link").inputValue() }
}

test("An approved Keeper retains the board and catches up after restart", async ({ page }) => {
  test.setTimeout(180_000)
  const temporary = await mkdtemp(join(tmpdir(), "tincanban-keeper-e2e-"))
  const directory = join(temporary, "node")
  let server: ChildProcessWithoutNullStreams | undefined
  let joining: ChildProcessWithoutNullStreams | undefined
  try {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    await addLead(page, "Before keeper")
    const { dialog, url } = await invite(page)
    joining = keeper("join", url, directory)
    const joined = output(joining, /Keeper joined/, 90_000)
    const joinExit = once(joining, "exit")
    await page.getByRole("button", { name: "Approve access" }).click()
    await joined
    await joinExit
    joining = undefined
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click()

    server = keeper("run", directory)
    await output(server, /Workspace updated/, 60_000)
    await stop(server)
    server = undefined
    expect(JSON.stringify(await inspect(directory))).toContain("Before keeper")

    await addLead(page, "While keeper offline")
    server = keeper("run", directory)
    await output(server, /Workspace updated/, 60_000)
    await stop(server)
    server = undefined
    const recovered = JSON.stringify(await inspect(directory))
    expect(recovered).toContain("Before keeper")
    expect(recovered).toContain("While keeper offline")
  } finally {
    await stop(joining)
    await stop(server)
    await rm(temporary, { recursive: true, force: true })
  }
})

test("A Keeper accepts an admitted editor change while the owner is offline", async ({ browser, page }) => {
  test.setTimeout(180_000)
  const temporary = await mkdtemp(join(tmpdir(), "tincanban-keeper-editor-e2e-"))
  const directory = join(temporary, "node")
  const guestContext = await browser.newContext()
  await guestContext.route("**/api/sync-signal**", route => route.fulfill({ status: 404 }))
  const guest = await guestContext.newPage()
  let server: ChildProcessWithoutNullStreams | undefined
  let joining: ChildProcessWithoutNullStreams | undefined
  try {
    await page.goto("/")
    await ensureJobSearchWorkspace(page)
    const owner = await invite(page)
    joining = keeper("join", owner.url, directory)
    const joined = output(joining, /Keeper joined/, 90_000)
    const joinExit = once(joining, "exit")
    await owner.dialog.getByRole("button", { name: "Approve access" }).click()
    await joined
    await joinExit
    joining = undefined
    await owner.dialog.getByRole("button", { name: "Close", exact: true }).first().click()
    server = keeper("run", directory)
    await output(server, /Workspace updated/, 60_000)

    const editor = await invite(page)
    await guest.goto(editor.url)
    const guestDialog = guest.getByRole("dialog", { name: "Device sync" })
    await guestDialog.getByRole("button", { name: "Accept and join" }).click()
    await editor.dialog.getByLabel("Participant role").selectOption("editor")
    await editor.dialog.getByRole("button", { name: "Approve access" }).click()
    await expect(guest.getByLabel("Mesh connected")).toBeVisible({ timeout: 30_000 })
    await guestDialog.getByRole("button", { name: "Close", exact: true }).first().click()
    await page.close()

    const updated = output(server, /Workspace updated/, 60_000)
    await addLead(guest, "Editor while owner offline")
    await updated
    await stop(server)
    server = undefined
    expect(JSON.stringify(await inspect(directory))).toContain("Editor while owner offline")
  } finally {
    await stop(joining)
    await stop(server)
    await guestContext.close()
    await rm(temporary, { recursive: true, force: true })
  }
})
