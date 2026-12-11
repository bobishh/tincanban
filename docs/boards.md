# Boards, sharing, and recovery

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
