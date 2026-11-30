## 1. Prove the Mesh command boundary

- [x] 1.1 Add an acceptance test that moves a card through a scoped participant with a direct Mesh peer and repeats the same operation with Rusty as the configured transport.
- [x] 1.2 Capture an expired existing participant with pending work and a retained checkpoint. Test in-place approval, an interrupted switch, and a duplicate command.

## 2. Connect the participant

- [x] 2.1 Reuse the Mesh identity and workspace admission path for scoped standing approval and automatic session refresh. Keep compatible readers for legacy grant and revocation evidence.
- [x] 2.2 Open the admitted checkpoint and apply subsequent changes through Mesh. Test grant application after expiry, revocation during an active session, and unavailable current authority.
- [x] 2.3 Route allowed card and chat commands through Tincanban's command handlers. Verify both workspace transport paths and the exact operation identifiers.

## 3. Integrate and migrate Job Hunt

- [x] 3.1 Publish the Tincanban participant contract and update the Reflux consumer to use it for connection, commands, and verified status.
- [x] 3.2 Prove the existing connection can switch atomically while preserving the workspace, participant, cards, and pending work. Verify recovery with both grant readers available.
- [x] 3.3 Release compatible readers and the participant flow. Migrate the existing job, run it once, and verify command acceptance and the configured summary deliveries.
