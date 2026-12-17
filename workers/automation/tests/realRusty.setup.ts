import { spawn, type ChildProcess } from "node:child_process"
import { createServer } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { profileFromIdentitySeedForDevice } from "../../../vendor/meta-mesh/packages/mesh-identity/src/index"
import { approveRustyScope } from "../../../src/app/rusty/rustyEnrollment"
import { discoverBlindKeeper } from "../../../src/app/rusty/rustyHttp"
import { toBase64Url } from "../../../src/domain/identity"
import { writeLocal } from "../../../src/localDb"
import { createPersonalRoot } from "../../../src/domain/personalRoot"
import { certificateHash } from "@meta-uber/mesh-identity"
import { confirmIdentityAuthorityFixture } from "../../../src/app/identity/identityAuthority.testSupport"
import { ensureRustyPersonPolicy } from "../../../src/app/rusty/rustyManagementClient"
import type { TestProject } from "vitest/node"

declare module "vitest" {
  export interface ProvidedContext {
    realRustyAccess: { origin: string; servicePublicKey: string; scopeId: string; readToken: string; writeToken: string; policyRevision: number }
  }
}

export default async function setup(project: TestProject) {
  Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange })
  const server = createServer()
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No Rusty loopback port")
  const port = address.port
  await new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok()))
  const origin = `http://127.0.0.1:${port}`
  const directory = await mkdtemp(resolve(tmpdir(), "automation-rusty-"))
  const binary = process.env.TINCANBAN_RUSTY_BINARY
  if (!binary) throw new Error("TINCANBAN_RUSTY_BINARY is required for the native Rusty fixture")
  const child: ChildProcess = spawn(binary, [directory, `127.0.0.1:${port}`],
    { env: { ...process.env, RUSTY_PUBLIC_ORIGIN: origin, RUSTY_LOG: "off" }, stdio: "ignore" })
  try {
    let ready = false
    for (let attempt = 0; attempt < 150 && !ready; attempt++) {
      if (child.exitCode !== null) throw new Error("Rusty exited during startup")
      try { ready = (await fetch(`${origin}/health`)).ok } catch { await delay(200) }
    }
    if (!ready) throw new Error("Rusty did not start")
    const owner = await profileFromIdentitySeedForDevice(new Uint8Array(32).fill(27), "Owner", new Uint8Array(32).fill(28))
    await writeLocal("tincanban.local_profile.v1", JSON.stringify({ identity: owner.identity, device: owner.device,
      certificate: owner.certificate, privateKeys: {
        devicePrivateKeyPkcs8: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", owner.privateKeys.devicePrivateKey))),
        identityPrivateKeyPkcs8: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", owner.privateKeys.identityPrivateKey!))),
      } }))
    await confirmIdentityAuthorityFixture(createPersonalRoot(owner, await certificateHash(owner.certificate)), [owner.certificate])
    const discovery = await discoverBlindKeeper(origin)
    await ensureRustyPersonPolicy(discovery, owner, true, { allowLegacyMigration: true })
    const access = { origin, servicePublicKey: discovery.servicePublicKey, scopeId: `automation-${crypto.randomUUID()}`,
      readToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      writeToken: toBase64Url(crypto.getRandomValues(new Uint8Array(32))), policyRevision: 0 }
    access.policyRevision = await approveRustyScope(access, owner, false, { scopePurpose: "workspace" })
    project.provide("realRustyAccess", access)
  } catch (error) {
    child.kill("SIGTERM")
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  return async () => {
    if (child.exitCode === null) {
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()))
      child.kill("SIGTERM")
      await exited
    }
    await rm(directory, { recursive: true, force: true })
  }
}
