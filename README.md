# Tincanban

Tincanban is a local-first board for cards, documents, attachments, and chat.
Changes save in your browser and sync with authorized peers when they reconnect.
You can also connect Rusty to keep an encrypted copy available when other devices
are offline.

[Open Tincanban](https://tincanban.meta-uber-engineer.dev/). If you already use
[Match](https://match.meta-uber-engineer.dev/), open that address to access its
local boards. Each browser origin has separate local storage.

## Use a board

- Create a board and add cards. Open **Sync → Add someone** to invite an editor
  or visitor. Approve access on the owner device.
- To use the same Identity on another device, sign in there and approve its app
  device. Board recovery needs a retained copy on an online peer or an approved
  Rusty service. Keep a second copy of boards you need. Recovery words restore
  your Identity.
- To share a read-only link without sign-in, connect a Rusty service that supports
  publication and enable **Public board** under **Settings → Workspace**. The
  owner chooses the board and publication server.
- To deliver job leads and application email to a board, start **Connect board**
  in a Reflux Job search workflow and review the granted permissions in Tincanban.

See the [board guide](docs/boards.md) for offline access, restoring boards, relay
settings, access changes, and workflow permissions.

## Run locally

Install Git and Node.js 22.12 or later on a supported Node line (22, 24, or 26
and later). Clone with submodules so Rust and TypeScript use the same MetaMesh
revision.

```sh
git clone --recurse-submodules https://github.com/bobishh/tincanban.git
cd tincanban
npm ci
npm run dev
```

Open the URL Vite prints. Use HTTPS when opening the development app from another
device so browser cryptographic APIs are available. The repository includes the
browser policy WASM. To rebuild it, use Rust 1.98.0, the
`wasm32-unknown-unknown` target, and `wasm-bindgen-cli` 0.2.118, then run
`sh scripts/build-browser-policy.sh`.

## Verify and release

```sh
npm run verify:meta-mesh
npm run quality
npm run quality:replica
npm test
npm run quality:size
```

Run the [Verify matrix](.github/workflows/ci.yml) locally before pushing a
release. The [development guide](docs/development.md) covers Chromium, the
loopback Iroh relay, Rusty, Identity, and native checks.

A successful Verify run on `main` seals separate frontend and Automation
artifacts and triggers their Cloudflare workflows. Each deployment checks the
artifact's source and reader compatibility. The Automation deployment also
checks for the imported Reflux participant. Compare `/health` with the candidate
commit after deployment. See the [release and recovery guide](docs/development.md#release).

## Repository map

| Path | Purpose |
| --- | --- |
| [`src/`](src/) | Browser app, board rules, and local replication |
| [`e2e/`](e2e/) | Browser acceptance scenarios |
| [`vendor/meta-mesh/`](vendor/meta-mesh/) | Pinned identity, transport, and replication SDK |
| [`crates/tincanban-keeper/`](crates/tincanban-keeper/) | Native board replica. See [Run a Keeper](docs/development.md#run-a-keeper) |
| [`workers/frontend/`](workers/frontend/) | Static frontend delivery and release checks |
| [`workers/automation/`](workers/automation/) | Automation Worker and runtime tests |
| [`services/reaction-runtime/`](services/reaction-runtime/) | Reflux reaction engine and proxy |

See [diagnostics](docs/diagnostics.md) for browser and Worker telemetry settings.
