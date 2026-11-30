## Why

Reflux identifies a Tincanban automation through a Rusty-specific connection. During recovery, the current flow tries to read with the expired participant access before applying the replacement approval, so an authorized owner can get stuck before activation.

## What Changes

- Connect the Reflux executor to the existing workspace as a scoped Mesh participant. Use Tincanban card and chat commands through that participant.
- Bind the owner's ongoing approval to the workspace, automation definition, executor identity, and permitted operations. Report access status from verified Mesh authority and allow the owner to revoke it separately.
- Resolve replication through the workspace's existing Mesh connection. A configured Rusty store can accept encrypted changes from the participant through its normal synchronization path.
- Migrate the existing Job Hunt connection in place and preserve its cards, pending work, and operation identifiers.

## Capabilities

### New Capabilities

- `mesh-participant-automation`: Scoped Tincanban automation over a workspace Mesh connection, including reconnect, routing, and revocation.

### Modified Capabilities

## Impact

Tincanban owns product commands and access scope. MetaMesh supplies participant identity, admission, and synchronization. Reflux stores the workspace connection and calls Tincanban commands. This change supersedes the transport-specific connection and approval in [service-automation-access](../service-automation-access/proposal.md) after cutover. Retained records from that change still need compatible readers.
