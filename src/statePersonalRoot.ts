import { sha256Base64Url, isCurrentIdentityProfile, type LocalProfile } from "./domain/identity"
import {
  createPersonalRoot,
  pruneForeignGenesisWorkspaceRefs,
  reconcilePersonalRootWorkspaces,
  registerWorkspaceInRoot,
} from "./domain/personalRoot"
import type { WorkspaceStorage } from "./storage"
import { createLocalRootIdentityAuthorityView } from "@meta-uber/mesh-identity"
import { defaultProofStore } from "./domain/proofs"
import { rootIdentityProfileState } from "./domain/identityProfileRoot"
import { mergeIdentityAuthorityView } from "./app/identity/identityAuthorityStore"
import { hasPendingLocalWorkspaceOwnershipIntent } from "./app/peer/localWorkspaceOwnershipIntent"

export async function initializePersonalRootCatalog(storage: WorkspaceStorage, profile: LocalProfile,
  catalog?: Awaited<ReturnType<WorkspaceStorage["listWorkspaceCatalog"]>>): Promise<void> {
  const { available, archived } = catalog ?? await storage.listWorkspaceCatalog()
  const workspaces = [...available, ...archived]
  const ownerById = new Map<string, string>()
  for (const workspace of workspaces) {
    const owner = await storage.readWorkspaceOwner(workspace.id)
    if (owner) ownerById.set(workspace.id, owner)
  }
  const certificate = new TextEncoder().encode(JSON.stringify(profile.certificate))
  const initialRoot = createPersonalRoot(profile, await sha256Base64Url(certificate))
  let created = false
  await storage.updatePersonalRootForIdentity(profile.identity.personId, async current => {
    let root = initialRoot
    if (current) {
      const { reconcileIdentityProfileRootPresentation } = await import("./domain/identityProfileRoot")
      try { root = await reconcileIdentityProfileRootPresentation(current) }
      catch { return current }
    }
    root.workspaces ??= {}
    created = current === null
    const sameIdentityRoot = root.identity.personId === profile.identity.personId
    const newlyAdded = sameIdentityRoot
      ? reconcilePersonalRootWorkspaces(root, workspaces.filter(workspace => ownerById.get(workspace.id) === profile.identity.personId))
      : []
    const removedStaleGenesisRefs = !created && sameIdentityRoot
      ? pruneForeignGenesisWorkspaceRefs(root, ownerById).length > 0
      : false
    const presentationRepaired = current !== null && (root.identity.displayName !== current.identity.displayName ||
      JSON.stringify(root.photo) !== JSON.stringify(current.photo))
    return created || newlyAdded.length > 0 || removedStaleGenesisRefs || presentationRepaired ? root : current
  })
  if (created && profile.privateKeys.identityPrivateKey) {
    const storedRoot = await storage.loadPersonalRoot()
    if (storedRoot?.identity.personId === profile.identity.personId) {
      const certificates = [profile.certificate, ...await defaultProofStore.listCertificates()]
        .filter(item => item.payload.personId === profile.identity.personId)
      const view = await createLocalRootIdentityAuthorityView(profile,
        { certificates, revocations: [] }, await rootIdentityProfileState(storedRoot))
      await mergeIdentityAuthorityView(view)
    }
  }
  if (await hasPendingLocalWorkspaceOwnershipIntent(profile.device.deviceId)) {
    const { completePendingLocalWorkspaceOwnershipTransfer } = await import("./app/peer/localWorkspaceOwnership")
    await completePendingLocalWorkspaceOwnershipTransfer({ profile,
      ensureCurrent: () => {
        if (!isCurrentIdentityProfile(profile)) throw new Error("Identity changed before registering added boards")
      },
      registerOwnerReference: reference => registerWorkspaceInCurrentRoot(storage, profile, reference.workspaceId, reference.ownerGrantHash),
    })
  }
}

export async function registerWorkspaceInCurrentRoot(
  storage: WorkspaceStorage,
  profile: LocalProfile,
  workspaceId: string,
  grantHash: string,
): Promise<void> {
  await storage.updatePersonalRootForIdentity(profile.identity.personId, root => {
    if (!root) return null
    root.workspaces ??= {}
    registerWorkspaceInRoot(root, workspaceId, workspaceId, grantHash)
    return root
  })
}
