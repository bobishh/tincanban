## ADDED Requirements

### Requirement: Connect the automation as a scoped Mesh participant

Tincanban SHALL connect a workflow to its workspace and executor identity through a verified Mesh participant connection. The owner's standing approval SHALL bind the workspace, definition, executor, access epoch, and allowed operations.

#### Scenario: Approve the existing participant after expiry

- **GIVEN** its legacy access has expired and the workspace owner approves the existing participant
- **WHEN** the replacement approval is submitted
- **THEN** the existing participant SHALL establish authorized Mesh access to the same workspace using that approval
- **AND** retrying the same approval SHALL retain the same participant, board, and pending work

#### Scenario: Continue with the owner offline

- **GIVEN** an admitted participant and an active standing approval
- **WHEN** it reconnects or its Mesh session expires while the owner is offline
- **THEN** it SHALL re-establish the session through Mesh under the original approval

### Requirement: Apply card commands through Tincanban

The executor SHALL use the Tincanban commands permitted by its scope. MetaMesh SHALL synchronize the resulting signed changes using the workspace's configured connections. Reflux SHALL identify the operation by its workspace, participant, and command identifier.

#### Scenario: Move a card with an available peer

- **GIVEN** an authorized participant, a permitted card move, and a reachable Mesh peer
- **WHEN** Reflux submits the move and the workspace has no Rusty connection
- **THEN** Tincanban SHALL apply the move and the peer SHALL admit the same signed change

#### Scenario: Synchronize a move through Rusty

- **GIVEN** the same scoped participant and a workspace whose Mesh connection uses Rusty
- **WHEN** Reflux submits the same type of move
- **THEN** Tincanban SHALL apply it under the same product permissions
- **AND** the configured transport SHALL synchronize the encrypted change according to its ordinary participant access rules

#### Scenario: Retry a command after losing the response

- **GIVEN** an applied command and an interrupted response
- **WHEN** Reflux retries with the same command identifier
- **THEN** the participant SHALL report the original result and preserve the single committed change

### Requirement: Enforce revocation and report verified access

Tincanban SHALL check current Mesh authority at the command boundary. Reflux SHALL report verified access, revoked access, and unavailable authority as distinct states. The owner SHALL be able to revoke the scoped approval independently of the workflow schedule.

#### Scenario: Revoke a participant with a live session

- **GIVEN** an executor with a live Mesh session and a queued card change
- **WHEN** the owner's revocation has been accepted before the change is admitted
- **THEN** the change SHALL be rejected and Reflux SHALL report revoked access

#### Scenario: Current Mesh authority is temporarily unavailable

- **GIVEN** a retained checkpoint and an approved command
- **WHEN** the executor cannot establish the current authority
- **THEN** the command SHALL remain queued and Reflux SHALL report unavailable authority
- **AND** recovery SHALL verify changes after the admitted checkpoint before admitting the command
