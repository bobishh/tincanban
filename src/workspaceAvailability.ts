/** Absence is recoverable; a storage or admission failure must retain its original cause. */
export class WorkspaceUnavailableError extends Error {
  readonly code = "workspace-unavailable"
  constructor() { super("The selected workspace is unavailable on this device.") }
}

export class WorkspaceBoundaryPendingError extends Error {
  constructor() { super("Waiting for board history referenced by an access update.") }
}

export type WorkspaceDocumentDiagnostic = { code: string; message: string; field?: string }

export class WorkspaceDocumentRejectedError extends Error {
  constructor(readonly diagnostic: WorkspaceDocumentDiagnostic) {
    super("Invalid workspace received.", { cause: diagnostic })
    this.name = "WorkspaceDocumentRejected"
  }
}
