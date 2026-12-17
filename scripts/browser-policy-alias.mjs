import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

// SDK dependencies and application admission must share one WASM heap.
export const browserPolicyAlias = {
  find: /^@meta-uber\/mesh-transport\/wasm$/,
  replacement: fileURLToPath(new URL("../src/vendor/browser-policy/tincanban_browser_policy.js", import.meta.url)),
}

// These static SDK entry points have no browser callers. Keep the full
// wasm-bindgen module for protocol tests, Automation and other SDK consumers.
const sdkOnly = new Set(`
admitTail admitWorkspaceChangeAuthorization admitWorkspaceChangeAuthorizations authorizationRecordPages
canReuseMemberBundle canonicalRevocations causalAdmissionPolicyId createCoownershipGenesisPayload
createDeviceEnrollment createScopeGenesis createScopeGenesisPayload createWorkspaceJoin decideOwnerCredential
deriveDeviceSeed evaluateCausalAdmission evaluateCausalAdmissionFromFrontier
knowsWorkspaceIssuer legacyRecoveryFromSamples mergeCoownershipLedgers nextAccessEpoch
nextVerifiedOwnershipTransition openIdentitySeed openIdentitySeedWithPassphrase pairingInviteUrl
parsePairingInvite planChangeAdmissionFlow planCoownershipFork planCoownershipResolution
planCoownershipTransition planGuestAdvertisements planInvitationAuthorityImport planMemberGrant
planOwnerCertificateRefresh planOwnershipAuthorityFlow planOwnershipTransitions planSuccessionPolicyRefresh
preferredSessionDirection prepareWriteEvidence publicKeyFromSeed reconcileReplicaSets recoveryPhraseFromEntropy
recoveryPhraseToEntropy requireChangeAuthorizationCoverage resourceAccess sealIdentitySeedWithPassphrase
selectMeshHandshakeBundle selectOwnershipTransfer selectScopedNeighbors signDeviceRoute signDurableAck
summarizeSuccession validateCoownershipLedger validateMeshCatalog verifyAutomationServiceApproval
verifyOwnerAttestedHistoryBaseline verifyOwnerAttestedHistoryBaselineFromParent
verifyOwnerAttestedPeerHistoryBaseline verifyOwnerAttestedPeerHistoryBaselineFromParent
verifyReceivedHistoryBaseline verifyReceivedHistoryBaselineFromParent

`.trim().split(/\s+/))

export function assertPolicyBindings(bundle, omitted) {
  for (const [file, output] of Object.entries(bundle)) {
    if (!file.endsWith(".js")) continue
    const code = output.type === "chunk" ? output.code : Buffer.from(output.source).toString()
    // The transport package declares independent wasm-bindgen wrappers.
    const names = new Set(code.replace(/\bstatic\s+\w+\s*\(/g, "(").match(/[a-zA-Z0-9_$]+/g))
    for (const name of omitted) {
      if (names.has(name)) throw new Error(`${file} uses browser policy method ${name}. Restore its SDK binding.`)
    }
  }
}

const asset = "tincanban_browser_policy_bg.wasm"
async function browserModule() {
  const { default: binaryen } = await import("binaryen")
  const bytes = await readFile(new URL(`../src/vendor/browser-policy/${asset}`, import.meta.url))
  const module = binaryen.readBinary(bytes)
  try {
    for (const { name } of WebAssembly.Module.exports(await WebAssembly.compile(bytes))) {
      const match = /^(?:wasmstatecore|wasmtincanbanadmission|wasmidentitycrypto|wasminvitations)_(\w+)$/.exec(name)
      if (match && sdkOnly.has(match[1])) module.removeExport(name)
    }
    module.runPasses(["remove-unused-module-elements"])
    const output = module.emitBinary()
    if (!WebAssembly.validate(output)) throw new Error("Invalid browser policy binary")
    return output
  } finally { module.dispose() }
}

// Emit before Vite hashes assets. Workers and the main entry share the same bytes.
let compiled
export function browserPolicyPlugin() {
  return {
    name: "tincanban-browser-policy", apply: "build", enforce: "pre",
    load: {
      filter: { id: /\/vendor\/browser-policy\/tincanban_browser_policy_bg\.wasm\?url$/ },
      async handler() {
        const ref = this.emitFile({ type: "asset", name: asset, source: await (compiled ??= browserModule()) })
        return `export default import.meta.ROLLUP_FILE_URL_${ref}`
      },
    },
    transform: {
      filter: { id: /\/vendor\/browser-policy\/tincanban_browser_policy\.js$/ },
      async handler(code) {
        const source = `new URL('${asset}', import.meta.url)`
        if (!code.includes(source)) throw new Error("Unknown wasm-bindgen policy loader")
        for (const item of this.parse(code).body.reverse()) {
          const node = item.declaration
          if (node?.type !== "ClassDeclaration") continue
          for (const method of node.body.body.reverse()) {
            if (method.static && sdkOnly.has(method.key.name)) code = code.slice(0, method.start) + code.slice(method.end)
          }
        }
        return `import policyUrl from "./${asset}?url"\n` + code.replace(source, "policyUrl")
      },
    },
    generateBundle(_, bundle) { assertPolicyBindings(bundle, sdkOnly) },
  }
}
