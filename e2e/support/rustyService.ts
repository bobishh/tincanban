import { spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export async function startRustyService(owner: unknown, corsOrigin: string) {
  return startRustyServiceWithEnvironment({
    RUSTY_TRUSTED_OWNER: JSON.stringify(owner),
    RUSTY_CORS_ORIGINS: corsOrigin,
  })
}

export async function startIdentityRustyService(corsOrigin: string, listenAddress?: string) {
  const origins = [...new Set([corsOrigin, process.env.IDENTITY_E2E_ORIGIN].filter(Boolean))].join(",")
  return startRustyServiceWithEnvironment({
    RUSTY_IDENTITY_AUTHORITY_ENFORCEMENT: "strict",
    RUSTY_CORS_ORIGINS: origins,
  }, listenAddress)
}

async function startRustyServiceWithEnvironment(env: Record<string, string>, listenAddress = "127.0.0.1:0") {
  const directory = await mkdtemp(join(tmpdir(), "rusty-mobile-"))
  try {
    let active = await spawnRusty(directory, listenAddress, env)
    const origin = active.origin
    return { origin, restart: async () => {
      await active.stop()
      active = await spawnRusty(directory, new URL(origin).host, env)
    }, close: async () => {
      await active.stop()
      await rm(directory, { recursive: true, force: true })
    } }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

async function spawnRusty(directory: string, listenAddress: string, env: Record<string, string>) {
  const child = spawn(resolve(process.env.TINCANBAN_RUSTY_BINARY ?? "../mesh-lighthouse/target/debug/mesh-lighthouse"),
    [directory, listenAddress], { env })
  const closed = new Promise<void>(done => child.once("close", () => done()))
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
    await closed
  }
  child.stderr?.on("data", chunk => { process.stderr.write(chunk) })
  try {
    const origin = await new Promise<string>((ready, reject) => {
      const timer = setTimeout(() => reject(new Error("Rusty did not start")), 10_000)
      child.stdout?.on("data", chunk => {
        const address = String(chunk).match(/listening on (127\.0\.0\.1:\d+)/)?.[1]
        if (address) { clearTimeout(timer); ready(`http://${address}`) }
      })
      child.once("error", error => { clearTimeout(timer); reject(error) })
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`Rusty exited ${code}`)) })
    })
    // The discovery handler hashes the executable on its first request.
    const discovery = await fetch(`${origin}/.well-known/mesh-lighthouse`, { signal: AbortSignal.timeout(30_000) })
    await discovery.text()
    if (!discovery.ok) throw new Error(`Rusty discovery failed with HTTP ${discovery.status}`)
    return { origin, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
