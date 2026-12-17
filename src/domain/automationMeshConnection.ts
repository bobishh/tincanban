import { z } from "zod"
import type { WorkspaceMemberBundle } from "@meta-uber/mesh-workspace"
import { isAutomationOrigin } from "./automationLifecycle"

export type AutomationMeshConnection = {
  version: 1
  routes: Array<{ relayUrl: string; peer: WorkspaceMemberBundle }>
}

const route = z.strictObject({
  relayUrl: z.string().max(2048).refine(isAutomationOrigin),
  peer: z.custom<WorkspaceMemberBundle>(value => Boolean(value && typeof value === "object" && "advertisement" in value)),
})
const connection = z.strictObject({ version: z.literal(1), secret: z.string().min(16).max(256).optional(),
  routes: z.array(route).min(1).max(16) })

/** Route advertisements are authenticated by MetaMesh before they are used. */
export function parseAutomationMeshConnection(value: unknown): AutomationMeshConnection {
  const { version, routes } = connection.parse(value)
  return { version, routes }
}
