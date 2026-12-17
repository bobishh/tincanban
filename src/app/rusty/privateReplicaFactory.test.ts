import { ref } from "vue"
import { beforeEach, expect, test, vi } from "vitest"
import type { BlindReplicaConfig } from "../../product-replica/config"

const mocks = vi.hoisted(() => ({
  provision: vi.fn(async () => ({})), pending: vi.fn(), create: vi.fn(), resume: vi.fn(), configurations: vi.fn(), conflicts: vi.fn(),
}))

vi.mock("./privateReplicaRepository", () => ({ privateReplicaBinding: () => "fixture-binding",
  getPrivateReplicaConfigurations: mocks.configurations, getPrivateReplicaConflictSummaries: mocks.conflicts }))
vi.mock("./provisionIdentityReplicas", () => ({ provisionIdentityReplicas: mocks.provision }))

const config: BlindReplicaConfig = {
  workspaceId: "workspace-route", origin: "https://rusty.example", scopeId: "scope-route",
  contentKey: "A".repeat(43), readToken: "B".repeat(43), writeToken: "C".repeat(43),
  servicePublicKey: "D".repeat(43), policyRevision: 3, keyEpoch: 1, cursor: 0, lastUploaded: "",
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pending.mockResolvedValue(undefined)
  mocks.create.mockReturnValue({ sync: vi.fn(async () => true) })
  mocks.resume.mockResolvedValue({ ...config, minimumWriterVersion: 2 })
})

test("Given a forgotten local board, when Rusty connections reload, then omit its data replica while retaining Identity and other boards", async () => {
  const { defaultStorage } = await import("../../storage")
  const root = vi.spyOn(defaultStorage, "loadPersonalRootForIdentity").mockResolvedValue({ identity: { personId: "owner" },
    workspaces: { [config.workspaceId]: { forgotten: true } } } as never)
  const other = { ...config, workspaceId: "retained-board" }
  const identity = { ...config, purpose: "identity" }
  mocks.configurations.mockResolvedValue([config, other, identity])
  mocks.conflicts.mockResolvedValue([])
  const state = { configs: ref([]), identityConfigs: ref([]), statuses: ref({}), profileSetupErrors: ref({}) }
  try {
    const { reloadPrivateReplicas } = await import("./privateReplicaFactory")
    await reloadPrivateReplicas("owner", state, new Map(), () => true)
    expect(state.configs.value).toEqual([other])
    expect(state.identityConfigs.value).toEqual([identity])
  } finally { root.mockRestore() }
})

test("Given only shared board access, when private delivery starts, then provision the participant's own Identity catalog independently of board ownership", async () => {
  const { provisionPrivateReplicas } = await import("./privateReplicaFactory")
  const shared = { ...config, boardAccess: { authorization: { payload: { version: 2 } } } } as BlindReplicaConfig
  const app = { getCurrentProfile: () => ({ identity: { personId: "editor" } }) }
  const state = { configs: ref([shared]), identityConfigs: ref([]), statuses: ref({}), profileSetupErrors: ref({}) }
  const guard = vi.fn(), reload = vi.fn(async () => {})
  await expect(provisionPrivateReplicas(app as never, state, guard, reload)).resolves.toEqual([])
  expect(mocks.provision).toHaveBeenCalledWith(app, [shared], new Set(), guard, expect.any(Function))
  expect(reload).toHaveBeenCalledOnce()
  expect(state.configs.value).toEqual([shared])
})
