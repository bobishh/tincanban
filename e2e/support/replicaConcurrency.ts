import { encodeBlindBytes } from "@meta-uber/mesh-replication/rusty-replica"
import { useTincanban } from "../../src/test/stateFixture"
import { discoverBlindKeeper } from "../../src/app/rusty/rustyHttp"
import { getReplicaConfigurations, setReplicaPreference } from "../../src/app/rusty/privateReplicaRepository"
import { approveRustyScope } from "../../src/app/rusty/rustyEnrollment"
import { syncWorkspace } from "../../src/app/rusty/workspaceSync"

export async function prepare(origin: string) {
  const app = useTincanban()
  const profile = app.getCurrentProfile()!
  const randomToken = () => encodeBlindBytes(crypto.getRandomValues(new Uint8Array(32)))
  const access = { origin, servicePublicKey: (await discoverBlindKeeper(origin)).servicePublicKey,
    scopeId: randomToken(), readToken: randomToken(), writeToken: randomToken(), policyRevision: 0 }
  access.policyRevision = await approveRustyScope(access, profile, false, { scopePurpose: "workspace" })
  await setReplicaPreference(profile.identity.personId, { ...access, workspaceId: app.activeWorkspace.id,
    keyEpoch: 1, contentKey: randomToken(), cursor: 0, lastUploaded: "" })
  return access.scopeId
}

export async function sync(scopeId: string): Promise<boolean> {
  const app = useTincanban()
  const profile = app.getCurrentProfile()!
  const selected = (await getReplicaConfigurations(profile.identity.personId)).find(config => config.scopeId === scopeId)
  if (!selected) throw new Error("Rusty connection is missing")
  return syncWorkspace(app, selected, () => {}, { send: true })
}
