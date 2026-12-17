import { readFile } from "node:fs/promises"
import type { TestProject } from "vitest/node"
import type { AutomationActivationPacket } from "../src/replica"

declare module "vitest" { export interface ProvidedContext { archiveActivationPacket?: AutomationActivationPacket } }

export default async function setup(project: TestProject) {
  const path = process.env.TINCANBAN_AUTOMATION_ARCHIVE_PACKET
  if (!path) throw new Error("Archive activation packet is unavailable")
  project.provide("archiveActivationPacket", JSON.parse(await readFile(path, "utf8")) as AutomationActivationPacket)
}
