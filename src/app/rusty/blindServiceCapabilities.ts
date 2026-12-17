export type BlindServiceCapabilities = { modes: string[]; applicationWrites: boolean; classification: boolean;
  snapshotCheckpoints?: { version: number; observedSequence?: boolean }; scopeManagement?: { version: number }; personManagement?: unknown; encryptedBlobChunks?: unknown;
  deviceAccessRestoration?: unknown; scopeEnrollmentRetry?: unknown; encryptedArchives?: unknown; archiveCoverageBatches?: unknown; archiveCoverageAggregates?: unknown }

function supportedEncryptedBlobChunks(capabilities: BlindServiceCapabilities): { maximumCiphertextBytes: 262160 } | undefined {
  if (!Object.hasOwn(capabilities, "encryptedBlobChunks")) return undefined
  const value = capabilities.encryptedBlobChunks
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1 ||
    !("maximumCiphertextBytes" in value) || value.maximumCiphertextBytes !== 262160) {
    throw new Error("Rusty encrypted chunk protocol upgrade required")
  }
  return { maximumCiphertextBytes: 262160 }
}

function supportsScopeManagement(capabilities: BlindServiceCapabilities): boolean {
  if (!Object.hasOwn(capabilities, "scopeManagement")) return false
  if (capabilities.scopeManagement?.version !== 1) throw new Error("Rusty management protocol upgrade required")
  return true
}

function supportedSingleVersion(capabilities: BlindServiceCapabilities, name: "scopeEnrollmentRetry" | "personManagement" | "deviceAccessRestoration", message: string) {
  const value = capabilities[name]
  if (Object.hasOwn(capabilities, name) && (!value || typeof value !== "object" || Array.isArray(value) ||
      (value as { version?: unknown }).version !== 1 || Object.keys(value).length !== 1)) throw new Error(message)
  return value !== undefined
}

export function supportedManagementFeatures(capabilities: BlindServiceCapabilities): { snapshotCheckpoints?: 1; snapshotWriteFence?: 1; scopeManagement?: 1; personManagement?: 1; deviceAccessRestoration?: 1; scopeEnrollmentRetry?: 1;
  encryptedBlobChunks?: { maximumCiphertextBytes: 262160 };
  encryptedArchives?: { version: 1; maximumCiphertextBytes: 262160 }; archiveCoverageBatches?: { version: 1; maximumObjects: 64 };
  archiveCoverageAggregates?: { version: 1; maximumChildren: 8; maximumHeight: 31 } } {
  const scopeManagement = supportsScopeManagement(capabilities)
  const scopeEnrollmentRetry = supportedSingleVersion(capabilities, "scopeEnrollmentRetry", "Rusty scope enrollment retry protocol upgrade required")
  const deviceAccessRestoration = supportedSingleVersion(capabilities, "deviceAccessRestoration", "Rusty device restoration upgrade required")
  const personManagement = supportedSingleVersion(capabilities, "personManagement", "Rusty person management protocol upgrade required")
  const encryptedBlobChunks = supportedEncryptedBlobChunks(capabilities)
  return { ...(capabilities.snapshotCheckpoints?.version === 1 ? { snapshotCheckpoints: 1 as const,
    ...(capabilities.snapshotCheckpoints.observedSequence === true ? { snapshotWriteFence: 1 as const } : {}) } : {}),
    ...(scopeManagement ? { scopeManagement: 1 as const } : {}),
    ...(scopeEnrollmentRetry ? { scopeEnrollmentRetry: 1 as const } : {}),
    ...(deviceAccessRestoration ? { deviceAccessRestoration: 1 as const } : {}),
    ...(personManagement ? { personManagement: 1 as const } : {}),
    ...(encryptedBlobChunks ? { encryptedBlobChunks } : {}),
    ...supportedArchiveFeatures(capabilities) }
}

function supportedArchiveFeatures(capabilities: BlindServiceCapabilities) {
  const encryptedArchives = supportedEncryptedArchives(capabilities)
  const archiveCoverageBatches = supportedArchiveCoverageBatches(capabilities)
  const archiveCoverageAggregates = supportedArchiveCoverageAggregates(capabilities)
  return { ...(encryptedArchives ? { encryptedArchives } : {}), ...(archiveCoverageBatches ? { archiveCoverageBatches } : {}),
    ...(archiveCoverageAggregates ? { archiveCoverageAggregates } : {}) }
}

function supportedArchiveCapability<T extends Record<string, number>>(capabilities: BlindServiceCapabilities,
  name: "encryptedArchives" | "archiveCoverageBatches" | "archiveCoverageAggregates",
  expected: T): T | undefined {
  if (!Object.hasOwn(capabilities, name)) return undefined
  const value = capabilities[name]
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Rusty archive protocol upgrade required")
  const record = value as Record<string, unknown>
  const keys = Object.keys(expected)
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key) || record[key] !== expected[key])) {
    throw new Error("Rusty archive protocol upgrade required")
  }
  return expected
}

function supportedEncryptedArchives(capabilities: BlindServiceCapabilities): { version: 1; maximumCiphertextBytes: 262160 } | undefined {
  return supportedArchiveCapability(capabilities, "encryptedArchives", { version: 1, maximumCiphertextBytes: 262160 })
}

function supportedArchiveCoverageBatches(capabilities: BlindServiceCapabilities): { version: 1; maximumObjects: 64 } | undefined {
  return supportedArchiveCapability(capabilities, "archiveCoverageBatches", { version: 1, maximumObjects: 64 })
}

function supportedArchiveCoverageAggregates(capabilities: BlindServiceCapabilities):
  { version: 1; maximumChildren: 8; maximumHeight: 31 } | undefined {
  return supportedArchiveCapability(capabilities, "archiveCoverageAggregates", { version: 1, maximumChildren: 8, maximumHeight: 31 })
}
