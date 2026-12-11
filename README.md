# Tincanban

Tincanban is a local-first board for cards, documents, files, and chat. Data saves
in your browser. Share selected boards with other people or connect your own
devices; offline edits synchronize when a peer or configured Rusty store becomes
reachable. Rusty stores encrypted copies without access to their contents.

Try the [web app](https://tincanban.meta-uber-engineer.dev/). The previous
[Match address](https://match.meta-uber-engineer.dev/) serves the same app. Browser
data is stored separately for each address; existing Match boards remain at the
Match address.

## Run locally

Requires Git and Node.js 22.12 or newer on the Node 22, 24, or 26+ lines.
Tincanban includes a browser policy built from its content rules and the pinned
MetaMesh verification code. To regenerate it, run `sh scripts/build-browser-policy.sh`
with Rust 1.98.0, the `wasm32-unknown-unknown` target, and `wasm-bindgen-cli` 0.2.118.

Rust and TypeScript use the same MetaMesh revision from the submodule.

```sh
git clone --recurse-submodules https://github.com/bobishh/tincanban.git
cd tincanban
npm ci
npm run dev
```

Open the local URL printed by Vite. Other devices require HTTPS for browser
cryptographic APIs.

## Checks

```sh
npm run verify:meta-mesh
npm run quality
npm test
npx playwright install chromium
npm run test:e2e -- --project=core
sh scripts/check-sdk-core.sh
npm run test:e2e -- --project=quiet-peer-typing
```

Required CI runs Chromium on Ubuntu, with a 15-minute limit per job. WebKit
projects remain available for explicit browser-specific checks and do not block
ordinary releases.

The required suite exercises recovery from predetermined peer and Rusty responses
in Vitest. Previously intermittent browser scenarios carry the
`@live-distributed` tag and can still be run manually. The nightly Verify run
uses two browser contexts, a local Iroh relay, and the pinned Rusty service to
restore an original board version across two archive generations.

Architecture checks run within `npm run quality`: dependency direction and cycle
rules include executable allowed/forbidden import fixtures; pattern rules reject
imports of SDK implementation files. `npm run quality:replica` separately checks
the headless product and automation boundaries. These checks enforce structural
contracts; domain ownership and client/server compatibility also require review
and behavior tests. See [architecture guidance](AGENTS.md).

The main-thread Automerge check runs in `npm run quality:history-thread`.
It inspects application TypeScript and Vue scripts for bulk Automerge operations,
known loading wrappers, and imports that bypass the document worker. Existing call sites are recorded by
file and function while migrating them. Remove the corresponding entry when a
call moves off the browser main thread.

The UI check limits window, popup and disclosure declarations per source file.
Run `node scripts/check-ui-surfaces.mjs --list` to see the file and line for each
declaration.

The SDK core check generates fresh TLC graphs, compares saved-board access decisions
with the Rust policy, and includes every SDK Rust library test, including the large
signed-history regression. Native SDK/service interoperability
runs in `npm run test:rusty-management`. Build Rusty, Tincanban's verifier with
`cargo build --locked -p tincanban-authority --example history_archive_verify`,
and the SDK's `verify_service_login` example first. Missing binaries fail setup.
Identity browser scenarios
run with `playwright.identity-bootstrap.config.ts` and an isolated Identity provider,
rather than being silently skipped by the core browser suite.

Browser CI and the `test:e2e` npm scripts start a loopback Iroh relay. To run
them locally, install `iroh-relay` 0.98.0 with its `server` feature or set
`TINCANBAN_E2E_IROH_RELAY_BINARY` to the installed executable. For archive
recovery, run `npm run test:e2e -- --project=attachment-session-recovery`.
Set `TINCANBAN_RUSTY_BINARY` to the pinned Rusty test binary and add
`--project=attachments-rusty --project=complete-device-state` for the full group.

## Release

The [Verify workflow](.github/workflows/ci.yml) builds and seals separate
frontend and Automation artifacts. A successful push run on `main` triggers
each deployment workflow. The deploy jobs check the artifact's commit and
producer attempt, verify its bytes, and preserve the active reader floors
before activating a Cloudflare version. A failed Verify run can still contain
artifacts for diagnosis.

Check the deployment workflows for the same source commit. The frontend and
Automation report their active build and SDK revisions at `/health`. The
frontend job also compares published asset bytes with the sealed artifact.
Use [Recover one tincanban component](.github/workflows/recover-release.yml)
when restoring a previous verified deployment. The recovery workflow checks
reader compatibility, and frontend recovery retains assets that open tabs
may still request.

The [reaction runtime workflow](.github/workflows/reaction-runtime.yml)
publishes the Reflux engine and proxy images. Reflux controls their activation.
The [reaction runtime README](services/reaction-runtime/README.md) describes
the host and state contract.

## Components

- [MetaMesh](https://github.com/bobishh/meta-mesh): identity, transport, and replication SDK.
- [Rusty](https://github.com/bobishh/rusty): optional storage for encrypted objects and signed receipts.

### Tincanban Keeper

Open **Sync**, select **Add someone**, and generate a link for one workspace.
Start pairing on the Keeper machine and approve Visitor access in the browser.

```sh
tincanban-keeper join "$INVITATION_URL" /path/to/replica
tincanban-keeper run /path/to/replica
```

Pairing saves the Keeper's local keys and signed approval in the replica
directory. The running Keeper fetches admitted changes over Iroh and stores its
encrypted checkpoint there. Reuse the directory to restart. With the Keeper
stopped, `tincanban-keeper inspect /path/to/replica` prints its saved board
projection.

## Sign in and restore boards

Sign in saves the approved app device independently of board loading. The app
asks the browser to protect local signing keys from automatic storage eviction;
denial does not block sign-in. The app then
loads the approved Identity catalog and existing board copies from its configured
Rusty services. The private catalog also discovers open devices of the same
Identity. If a board has no available Rusty copy, an approved device can receive
its signed history directly from another open device of the same Identity with
current access to that board, including editor and visitor access. This does not
require connecting that board to Rusty. Catalog discovery still needs an available
Identity catalog or a previously received peer address. Another copy must exist;
Identity alone does not contain board history or attachments. A participant can
save its private catalog on an Identity-approved Rusty service independently of
board ownership; shared board credentials never authorize uploading that catalog
to an unapproved service. If loading is interrupted, the app stays signed in;
select **Retry loading boards**. Installed catalog access resumes after reload
without another sign-in. If Identity could not deliver catalog access, retry asks
Identity for a fresh catalog approval; the saved device approval remains valid.
An untouched
`Untitled` starter does not replace a restored board as the selected board.
Edited starters remain available and keep their current selection.

Retained boards open before network recovery. Once the catalog has arrived, a
resumed request with every catalogued board retained finishes locally. Missing
copies and their retry control appear in **Workspaces**, without covering an
available board. When saved connections contain different transport keys, the
app probes verified peer routes before selecting a connection; failed probes do
not replace local credentials or board history. Signed workspace authority is restored independently of transport-key selection.
A connection conflict cannot prevent Rusty from recovering the existing board.
An incomplete local authority record also does not suppress retrieval of Rusty’s
signed ledger. The peer handshake still requires a verified board copy.

Private Identity recovery state also retains signed workspace contacts and the
workspace transport credential. A restored device checks that evidence against
workspace authority before reconnecting to participants. A saved address is a
bootstrap contact, not proof that a device is online. The optional contact component
uses bounded compression while retaining support for earlier JSON snapshots;
decompressed data still passes the same signature and authority checks. Route
components retain a 900 KiB encoded limit and an 8 MiB decoded limit, so
repeated signed ledgers can merge without exceeding the profile's 1 MiB wire
budget. The `workspaceRouteRecovery@1` reader contract prevents rollback to
clients that cannot read these expanded catalogs.
Recovery contacts retain every live lease and the two most recent expired or legacy
addresses per device; old browser instances do not accumulate indefinitely.
Direct peer delivery does
not wait for Rusty access registration; unavailable storage retries independently.
Legacy participant storage settings stay pending until the owner supplies current
signed access, preserving local edits in the meantime.

Access issuance counts verified grants retained in signed history, saved credentials,
and participant records as well as the local proof store. To replace conflicting
grants with the same current role, the owner selects the participant in **Sync**
and chooses **Refresh access**. This issues a newer grant with the existing editor
or visitor role; it preserves history and local content. Conflicting current roles,
revoked membership and departed participants cannot be renewed this way. Rusty
access follows the new grant through signed revocation of its previous principal;
direct peer delivery continues independently.

Identity supplies its approved Rusty services during sign-in. The optional
`VITE_PUBLIC_BOARD_ORIGIN` hint remains supported for older Identity profiles
that have not approved their catalog service yet and for reading original public
board addresses. It does not select or enable a board's publication server.

Board delivery stores full encrypted snapshots and, between them, document changes
with their signed write evidence. Browsers and automation use the same payload
reader; neither Rusty nor a storage receipt grants editing authority. History
baselines travel through owner checkpoints. Chat, access-policy and attachment
changes still send a full snapshot. Missing change dependencies pause that object
without advancing its cursor. Visible pages poll every two seconds; hidden pages
use a fifteen-second fallback and sync when visibility changes. If an inline
history proof makes a snapshot exceed the storage object limit, the snapshot
can reference a confirmed archive in the same Rusty scope. The reader verifies
the original signed proof and retrieves it from the archive when needed. Browsers
opened before the rollout need a reload to read this format. Rollback must
retain workspace snapshot reader version 4 in the frontend and Automation.

Identity delivery replaces redundant encrypted snapshots after eight retained
copies, once every stored state has been verified and merged. The replacement
preserves signed profile history, recovery evidence, and unknown optional
components. An incomplete or rejected state prevents replacement.

## Mesh relay settings

Open **Settings → Identity → Mesh relay** to choose the relay policy for this
browser. By default Mesh uses the public Iroh relays for signaling and peer
sessions. **Rusty relay only** uses the relay advertised by the selected Rusty
service. **Specified relay URLs only** uses the HTTPS origins you enter, one per
line. Save and reload to apply the setting. Peers using custom relays need a
relay in common. Local boards and Rusty storage reads remain available when the
chosen relay is unreachable.

An attachment opens from the verified local copy, then from Rusty storage if a
copy is available, or directly from an authorized peer over WebRTC. A Mesh relay
session can still synchronize a board when WebRTC is unavailable. In that case,
an uncached attachment can be opened once it reaches Rusty or a WebRTC peer is
available.

## Leave a workspace

**Leave mesh** ends local participation immediately, without another device online
or another owner approval. Choose whether to keep a read-only copy. Removing the
copy hides the board immediately; a durable local delivery queue retains its final
snapshot, signed history and locally available files. Delivery retries while the
app is open and resumes after reload. New local edits and chat messages are blocked.

A verified participant must confirm durable receipt of the final snapshot and
files before the hidden copy is cleaned up. The mesh propagates that received copy
to other participants. The sender then publishes its signed departure and retains
that proof separately to answer returning peers. Data still referenced by another
local identity is preserved. Owners must transfer ownership before leaving.

The frontend declares the `workspaceDeparture@1` reader contract. Clients that
observe this contract must support pending departures before continuing writes;
older tabs reload through the existing release compatibility check.

If an owned board's saved connections use different keys, **Sync** offers
**Create new connection**. This explicit owner action preserves the local board,
cards and signed authority, then creates a fresh connection key. Existing
participants and Rusty need new invitations. The installed key survives reload;
conflicting recovery evidence is never selected arbitrarily.

## Diagnostics

Browser diagnostics use the configured TinSink endpoint. The default `errors`
level retains error/fatal messages, failure events and failed operation/HTTP spans;
successful operation spans are discarded before export. Set
`VITE_SYNC_TELEMETRY_LEVEL=all` only for an explicit debugging session, then restore
`errors` and rebuild. `VITE_STARTUP_DIAGNOSTICS` normally stays `0`. Deployment
configuration does not override a device's saved diagnostics opt-out.
Cloudflare Workers Logs are disabled for the static frontend; TinSink diagnostics
remain independent of that setting.

## Public boards

Connect Rusty to a board in **Sync**, then enable **Public board** in
**Settings → Workspace**. The owner approves readable publication of that board's
visitor-visible content and attached files; private workspace history and keys
remain encrypted. The connected Rusty must advertise public-board publication.
With several connections, choose a publication server explicitly. Its address is
saved in the owner-signed board state so other authorized devices and automations
update the same public copy.

Copy the board address from the browser. Its publication location is included
automatically; visitors need no Identity or local board data. Existing devices
retain normal verified editing access at the same address. Original addresses
without a server parameter remain readable through the configured publication
server. Local navigation hints never deny an available public copy.

Changes reach the public copy while an authorized client or automation is running.
Disconnecting Rusty pauses delivery; the last published copy stays public until
the owner disables public access. Reconnect the same server to resume updates.
Disable public access before choosing another publication server. Withdrawal
stops anonymous reads; copies already downloaded cannot be recalled.

## Existing owner devices

A participant retaining a board can open **Sync → Connect owner device** to show
an expiring QR code and link. Open that link on a device already signed in to the
board's owner Identity and confirm the connection. The verified copy keeps its
workspace ID, ownership and participant roles, and joins the owner's catalog.
The source needs its retained board history and signed participant access.
A configured Rusty connection is transferred with its current owner proof; a
board without Rusty can reconnect directly between devices.
Existing owner copies with missing peer routes also reconnect through another
connected board of that Identity, merging both devices' retained edits.

## Workflow connections

Start **Connect board** from a Reflux Job search workflow. Tincanban lets the same
Identity choose an existing board and review the workflow's access before returning
to Reflux. The approval shows website and email intake, permitted columns and
fields, and its lifetime. Reading includes the entire workspace and its documents;
card writes follow the approved automation scope. The board needs a connected
Rusty writer. Interrupted delivery resumes the retained approval.

The project is experimental. Working offline requires the app to have loaded
first. Recovery words restore identity, not board history or attachments;
recovering those requires another copy.
