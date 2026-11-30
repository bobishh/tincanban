## Context

Reflux schedules the workflow and submits findings. Tincanban defines board commands and the operations an automation can perform. MetaMesh admits participants and synchronizes signed workspace changes.

The current connection binds the executor to a particular Rusty issuer. Upgrade preparation reads through that same connection before it applies its replacement grant. The participant can therefore require the credential it is trying to replace. Rusty already has a role in the replication layer, where it accepts encrypted changes from participants that meet the storage scope's normal access rules.

## Goals / Non-Goals

The change covers the existing participant, its owner approval, current access status, and card and chat commands. It preserves the board and the installed Mesh connections. Transport selection and storage protocol remain features of workspace synchronization.

## Decisions

### Connect by workspace and participant

Reflux records the workspace, workflow definition, participant identity, and a durable Mesh connection reference. Its Tincanban client opens the participant and submits product commands. Tincanban checks the command against the approved scope and writes the same signed change a scoped Tincanban participant would make. Keep create and move operations in the existing command handlers and preserve their idempotency keys.

Use the same connection for direct peer synchronization and for a workspace with encrypted storage. MetaMesh resolves routes from the admitted connection and applies its existing storage enrollment and signed-request protocol. The runtime's egress enforcement accepts destinations from that verified connection. A card command carries workspace identity and product identifiers, without a transport address or storage credential.

### Validate current workspace authority

Bind the standing approval to the workspace, definition, executor, access epoch, and allowed operations. Use existing Mesh identity and workspace grant verification. The authority responsible for applying a command checks current membership and revocation before the command mutates the board. If the runtime cannot establish current authority, keep work queued. Report verified access and connection failures separately in Reflux. Refresh any session credentials through the Mesh connection while the owner is offline.

Use a standing workspace membership grant for automation. The owner approves a participant and its command scope once. Peers authenticate the participant through normal Mesh admission and evaluate its signed changes against the grant, workspace authority, and causal revocation boundaries. A revocation keeps changes already covered by its signed frontier and rejects later changes under the revoked grant.

The workspace chooses a reachable synchronization route. When encrypted storage is configured, it can issue an automatically refreshed device credential under the same workspace membership. The credential authorizes storage requests. Peers admit board changes under the owner's signed workspace grant. Existing issuer-bound approvals and their operation receipts retain their signed interpretation during migration.

Use the admitted checkpoint and subsequent changes to obtain current authority. Renewal reopens an existing compact history basis from retained evidence and advances from the verified frontier. The participant identity handshake proves possession of the existing participant key against its retained binding. Verify the owner's current scope and authority when applying a new grant. This lets an owner approve an expired connection before the participant has access to read the board again.

### Migrate the existing participant

Keep readers for currently stored grants, pending work, command keys, and encrypted state. Verify the same workspace and participant at cutover. Make the replacement active only after owner approval, Mesh admission, and a successful scoped read. Commit the cutover atomically with the active connection reference. Make a lost response safe to retry with the same approval, and carry forward revocation evidence. The established replication path can deliver previously admitted changes after cutover.

## Risks / Trade-offs

- A cached workspace checkpoint can lag a revocation. Require current authority at the command boundary and defer the command when the Mesh route is unavailable.
- A workspace can have multiple replication routes. Verify that provider switching keeps the same authority, command scope, and operation identifiers.
- Existing connections might have only a Rusty-specific grant. Preserve its signed interpretation and require a scoped owner approval for migration. Retain readers for both formats through rollout.
