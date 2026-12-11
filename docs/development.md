# Development and releases

## Checks

```sh
npm run verify:meta-mesh
npm run quality
npm run quality:replica
npm run test:coverage -- --exclude src/sync/workspaceAdmissionScale.test.ts
npm test -- src/sync/workspaceAdmissionScale.test.ts --maxWorkers=1
npx playwright install chromium
npm run test:e2e -- --project=core
npm run test:e2e -- --project=quiet-peer-typing
npm run quality:size
npm audit --audit-level=moderate
```

Required CI runs Chromium on Ubuntu, with a 15-minute limit per job. WebKit
projects remain available for explicit browser-specific checks and do not block
ordinary releases.

Run the [Verify job matrix](../.github/workflows/ci.yml) locally before a release
push. It also checks the SDK, formal models, the Automation Worker, and browser
acceptance against the pinned Rusty and Identity services.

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
and behavior tests. See [architecture guidance](../AGENTS.md).

The main-thread Automerge check runs in `npm run quality:history-thread`.
It inspects application TypeScript and Vue scripts for bulk Automerge operations,
known loading wrappers, and imports that bypass the document worker. Existing call sites are recorded by
file and function while migrating them. Remove the corresponding entry when a
call moves off the browser main thread.

The UI check limits window, popup and disclosure declarations per source file.
Run `node scripts/check-ui-surfaces.mjs --list` to see the file and line for each
declaration.

Run `sh scripts/check-sdk-core.sh` to generate fresh TLC graphs, compare
saved-board access decisions with the Rust policy, and run every SDK Rust
library test, including the large signed-history regression.
Run `npm run test:rusty-management` for native interoperability. Build the
pinned Rusty binary, Tincanban's verifier with
`cargo build --locked -p tincanban-authority --example history_archive_verify`,
and the SDK's `verify_service_login` example first. Missing binaries fail setup.
For Identity browser scenarios, set `IDENTITY_E2E_PROVIDER_DIR` to the isolated
provider checkout and `IDENTITY_E2E_ORIGIN` to its loopback URL. Use the Identity
Playwright configs and provider revision listed in Verify. The Automation jobs
use Node.js 24 and the `pnpm` version pinned in Verify.

Browser CI and the `test:e2e` npm scripts start a loopback Iroh relay. To run
them locally, install `iroh-relay` 0.98.0 with its `server` feature or set
`TINCANBAN_E2E_IROH_RELAY_BINARY` to the installed executable. For archive
recovery, run `npm run test:e2e -- --project=attachment-session-recovery`.
Set `TINCANBAN_RUSTY_BINARY` to the pinned Rusty test binary and add
`--project=attachments-rusty --project=complete-device-state` for the full group.

## Release

The [Verify workflow](../.github/workflows/ci.yml) builds and seals separate
frontend and Automation artifacts. A successful push run on `main` triggers
each deployment workflow. The deploy jobs check the artifact's commit and
producer attempt, verify its bytes, and preserve the active reader floors
before activating a Cloudflare version. A failed Verify run can still contain
artifacts for diagnosis.

Check the deployment workflows for the same source commit. The frontend and
Automation report their active build and SDK revisions at `/health`. The
frontend job also compares published asset bytes with the sealed artifact.
Use [Recover one tincanban component](../.github/workflows/recover-release.yml)
when restoring a previous verified deployment. The recovery workflow checks
reader compatibility, and frontend recovery retains assets that open tabs
may still request.

The [reaction runtime workflow](../.github/workflows/reaction-runtime.yml)
publishes the Reflux engine and proxy images. Reflux controls their activation.
The [reaction runtime README](../services/reaction-runtime/README.md) describes
the host and state contract.

## Run a Keeper

Build the Keeper from the repository root with
`cargo build --locked --manifest-path crates/tincanban-keeper/Cargo.toml`.
With the resulting binary on `PATH`, open **Sync**, select **Add someone**, and
generate a link for one workspace.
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
