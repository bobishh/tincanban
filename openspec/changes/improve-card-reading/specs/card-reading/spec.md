## ADDED Requirements

### Requirement: Change stage from the card

The card SHALL present the board's configured stage shortcuts in order, indicate the current stage once, and use the same move permissions and archive semantics as the board. The canvas SHALL provide the same stage control.

#### Scenario: Change stage on a phone

- **GIVEN** an editable card in To do and a phone-sized viewport
- **WHEN** the user opens the card and selects Doing
- **THEN** the card and board show Doing without opening an editor
- **AND** the stage persists after reloading

#### Scenario: Retry a failed stage change

- **GIVEN** the card's stage change cannot be saved
- **WHEN** the write fails
- **THEN** the committed stage returns and the card reports the error
- **AND** another stage selection can be attempted

### Requirement: Keep the card readable

The card SHALL open to a summary with an explicit path to materials. Materials SHALL expose long text, papers, attachments, grouped content and correspondence, with a way to jump to a named block. The full-screen canvas SHALL expose the same card content through its objects, with existing discussion references available.

#### Scenario: Read a card with a long source and notes

- **GIVEN** a card with filled fields, long source text, notes and recorded changes
- **WHEN** the user opens the card
- **THEN** the summary and stage control are available on the first screen
- **AND** the source and notes are reachable in Materials and on the canvas

### Requirement: Open history independently

History SHALL appear in its own card tab. Its default view SHALL show action, author and time. Technical metadata, archived history and authorized version restoration SHALL remain accessible there.

#### Scenario: Inspect a change

- **GIVEN** a card with recorded changes
- **WHEN** the user opens History
- **THEN** the user can read the action, author and time without reading technical identifiers
- **AND** can explicitly inspect and copy the full change hash

### Requirement: Configure previews for the board

The board SHALL expose one shared preview editor in workspace settings for authorized users. Its selections SHALL apply to board cards, including their selected fields and note color marks.

#### Scenario: Apply a shared preview

- **GIVEN** an owner with two cards on a board
- **WHEN** the owner changes the preview in board settings and confirms it
- **THEN** both compact cards reflect the setting after saving and reloading
