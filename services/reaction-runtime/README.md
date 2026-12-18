# Reflux reaction engine

Tincanban sends HTTP requests to Reflux. Reflux selects the existing reaction,
verifies the service route, and runs the shared participant engine. Owner and
instance signatures retain their original public origin and signed bytes.

This image contains `/reaction/engine.mjs`, a portable domain module. It has no
HTTP listener, database driver, writable state volume, scheduler, or standalone
service. Reflux supplies the readonly source, secrets and Node host, serializes
participant operations, and persists identity, replica, command receipts and
the workspace checkpoint and unconfirmed uploads in the reaction's PostgreSQL state. The same encrypted
identity and exact pending commands survive process exit and deployment.

The **Job search automation** reflex has its own workflow, rules and run history
in Reflux. Website submissions and retained email are its inputs. It references
the existing participant for identity, grants, sync state and pending commands;
creating the reflex does not create another participant or copy keys. Reflux owns
the production rules in `priv/reactions/job_search/reaction.ts`; source activation
is separate from publishing this image.

`defaultReaction.ts` illustrates classification and scoped item commands through
the shared automation pipeline. Forwarding
confirmations and conditional reminders remain review events without AI. Email
classification uses the same durable CLEF journal as other reactions; queued
commands retain the original event and raw MIME. Input and command envelopes are
bounded at 2 MiB to carry the maximum 1 MiB raw message in base64url, while source,
AI, result and output JSON remain bounded at 1 MiB. A command is completed only
after a peer durably acknowledges its signed change or Rusty confirms storage. Retries retain the
original classification evidence, command ID and bytes.

A confidently relevant email that uniquely matches an existing card can append to
its approved Notes field when no status move applies. Matching uses message
references, a job URL, or company and role together; ambiguous matches remain in
review. The note retains the parsed message, sender and original date, preserves
existing notes and leaves workflow status unchanged. Retained delivery markers
prevent repeated message text across retries and forwarded copies. A missing
Notes binding, unrelated mail or uncertain classification never authors a note.

A confirmed application receipt can create a card directly in the approved Applied
column when no existing application matches and company and role are explicit in
the email. The receipt parser accepts labeled fields and common English/German
application acknowledgements; missing or conflicting identities remain in review.
The engine owns receipt parsing and automatic creation; the Reflux host returns
its outcome without a second creation pass.
The full email, sender and date are retained in Notes. Original posting evidence
remains unavailable until a real posting is captured; email text never masquerades
as a fetched vacancy page. Subsequent delivery matches the existing card instead
of creating another. The same scoped replica author owns creation, notes and retry.

Email vacancy pages are fetched only when Reflux grants the reaction the
`job-page-fetch` operation for source-retained URLs. Reflux limits that grant to
three public HTTPS DNS hosts and scopes proxy access to those hosts. The shared
extractor also enforces public-address checks, redirect limits, an 8-second
timeout and a 1 MiB response-body limit; failed or ungranted fetches leave the
email without vacancy evidence; explicit receipt fields can still record a new
application without inventing posting content.

Reflux owns the runtime binding and state lifecycle. The one-time legacy import
runs offline in Reflux; neither this engine nor Tincanban connects to PostgreSQL.
Build and verify with `node services/reaction-runtime/build.mjs`, then
`node services/reaction-runtime/dist/run-tests.mjs` and
`node --test services/reaction-runtime/architecture.test.mjs`.
To include delivery after a lost receipt and a restart, export
`TINCANBAN_AUTOMATION_REAL_RUSTY=1` and set `TINCANBAN_RUSTY_BINARY` to the
local Rusty executable before building and running the tests.

Scheduled discovery in Reflux reads fresh admitted applications through the same
participant, including archived cards. Posting identity normalizes tracking and
official ATS posting/application URL variants. Rediscovery retains the existing
card and stage; a different opening at the same company can create another Lead.
An existing-card outcome is distinct from a new mutation and does not invent a
storage receipt.

For a `private-task@1` participant, the Reflux host calls `createPrivateTask`
with the current owner, workspace, approved inbox and a stable event ID.
After a restart, retrying that event with the same content returns the original
card ID. Different content for the same event fails. The participant only
accepts new tasks while the board remains private and the inbox remains active.

Job intake participants can publish ordinary signed messages in workspace chat.
The client attributes them to the owner of their signed grant as **Name
(Automation)** while retaining the executor's signature and identity. The existing
**Authorize automation** flow shows chat publication alongside approved card
operations. Message IDs stay stable across retries; Reflux confirms delivery only
after native replica synchronization completes. Telegram retains its existing bot
identity.

The enforcing CONNECT proxy permits HTTPS only to the bound Rusty origins and
`api.cloudflare.com`, rejecting private addresses. Reflux starts the engine on a
per-run internal network, mounts only readonly source/secrets/host, drops Linux
capabilities, and provides bounded temporary storage. No Docker socket or
workspace is exposed to the engine.
