## Context

The card has a reading window and a full-screen canvas. Long fields, documents, correspondence and history currently share one rendering list. The board already has authoritative column and preview configuration.

## Goals / Non-Goals

**Goals**

- Make the first phone screen useful for scanning and changing a card's stage.
- Keep long materials, grouped objects, and existing discussion anchors accessible across views.
- Make card history readable and retain archived loading, copying and restoration.
- Make one board-level preview editor easy to find on desktop and phone.

**Non-goals**

- Changes to replication, history storage, paper animation or board workflow semantics.

## Decisions

1. The reading window opens to Overview. Short descriptions and compact fields belong there. Long descriptions, long fields, paper, files and correspondence are available from Materials. Explicitly grouped blocks stay together. The existing full-screen control opens the canvas. Its status control stays within reach while the camera pans.
2. History has its own tab and is projected when opened. Entries show action, time and author. A separate technical view within History offers identifiers and raw metadata, including copying.
3. Column selection uses the configured button labels and order and the existing queued move and archive commands. The card reflects the presented workspace document. A rejected write restores committed placement and leaves a visible error and a path to retry.
4. The preview editor uses the board schema draft and its existing review flow. Settings exposes the editor in Workspace and board edit mode links to the same editor. Existing per-card canvas positions, groups, and folds remain readable.

## Risks / Trade-offs

- A link to an existing discussion must select the reading view that contains its source before highlighting it.
- Keeping the column control in reach on the canvas uses one toolbar row on phones.
