/* global __TINCANBAN_BUILD_COMMIT__ */
import type { BlindServiceCapabilities } from "./blindServiceCapabilities"
import { rustyRequestFailure } from "./replicationErrors"
import type { Context } from "@opentelemetry/api"
import { diagnosticHttpRequest } from "../../domain/httpDiagnostics"
import { fetchRusty, readRustyJson } from "@meta-uber/mesh-replication/rusty-replica"

export type RustyRequestInit = RequestInit & { diagnosticContext?: Context }

export async function fetchBlind(url: string, init: RustyRequestInit): Promise<Response> {
  const { diagnosticContext, ...requestInit } = init
  const headers = new Headers(init.headers)
  if (!headers.has("X-Rusty-Client")) headers.set("X-Rusty-Client", "tincanban")
  const build = typeof __TINCANBAN_BUILD_COMMIT__ === "undefined" ? "" : __TINCANBAN_BUILD_COMMIT__
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(build) && !headers.has("X-Rusty-Build")) headers.set("X-Rusty-Build", build)
  try {
    return await diagnosticHttpRequest(url, { ...requestInit, headers }, fetchRusty, diagnosticContext)
  } catch (error) {
    throw rustyRequestFailure(error)
  }
}

export async function readBlindJson<T>(response: Response, maximumBytes = 32 * 1024 * 1024): Promise<T> {
  try { return await readRustyJson(response, maximumBytes) as T }
  catch (cause) { throw rustyRequestFailure(cause, response.status) }
}

export async function discoverBlindKeeper(input: string): Promise<{ origin: string; servicePublicKey: string; serviceId: string; snapshotCheckpoints?: 1; snapshotWriteFence?: 1; scopeManagement?: 1; personManagement?: 1; deviceAccessRestoration?: 1; scopeEnrollmentRetry?: 1;
  encryptedBlobChunks?: { maximumCiphertextBytes: 262160 }; encryptedArchives?: { version: 1; maximumCiphertextBytes: 262160 };
  archiveCoverageBatches?: { version: 1; maximumObjects: 64 }; archiveCoverageAggregates?: { version: 1; maximumChildren: 8; maximumHeight: 31 } }> {
  const { discoverRustyService } = await import("@meta-uber/mesh-replication/rusty-management")
  const discovered = await discoverRustyService(input, (request, init) => fetchBlind(String(request), init ?? {}))
  return { origin: discovered.origin, servicePublicKey: discovered.servicePublicKey, serviceId: discovered.serviceId,
    ...(await import("./blindServiceCapabilities")).supportedManagementFeatures(discovered.capabilities as BlindServiceCapabilities) }
}
