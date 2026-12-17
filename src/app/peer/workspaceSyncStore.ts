export type WorkspaceSyncStore = {
  hasWorkspace: (id: string) => Promise<boolean>
  /** Heads from the admitted local document, excluding quarantined causal evidence. */
  readAuthorityHeads?: (id: string) => Promise<string[]>
  reclassify?: (id: string) => Promise<void>
  /** Records a verified same-person owner offer in this device's personal catalog. */
  recordVerifiedOwnerWorkspace?: (id: string) => Promise<void>
  activate: (id: string) => Promise<void>
  readPeerChat?: (id: string, known: Set<string>) => Promise<readonly unknown[]>
  mergeChat?: (id: string, value: unknown, history: boolean, remoteDeviceId?: string, ensureCurrent?: () => Promise<void>) => Promise<void>
  readMesh?: (id: string) => Promise<unknown>
  mergeMesh?: (id: string, value: unknown) => Promise<void>
  peerAttachments?: boolean
}
