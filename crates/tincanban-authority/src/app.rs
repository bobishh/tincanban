use std::collections::BTreeMap;

use automerge::{
    ActorId, AutoCommit, AutoSerde, Change, ObjId, ObjType, ROOT, ReadDoc, ScalarValue,
    transaction::{CommitOptions, Transactable},
};
use meta_mesh_core::{
    AppAuthority, WorkspaceRole, blob::BlobDescriptor, causal_admission::AdmissionContent,
    history_preparation::HistoryPolicyVersions,
};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::{
    causal_policy::{HISTORY_POLICY, TincanbanContentPolicy},
    validate_workspace_transition,
};

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TincanbanCommand {
    RenameWorkspace {
        title: String,
    },
    CreateItem {
        item_id: String,
        column_id: String,
        title: String,
        values: Map<String, Value>,
        created_at_ms: u64,
    },
}

#[derive(Default)]
pub struct TincanbanAuthority {
    content: TincanbanContentPolicy,
}

impl AppAuthority for TincanbanAuthority {
    type Command = TincanbanCommand;
    type State = Value;
    type PublicProjection = Value;
    type Error = String;

    fn policy_id(&self) -> &'static str {
        HISTORY_POLICY.current
    }

    fn policy_versions(&self) -> HistoryPolicyVersions<'_> {
        HISTORY_POLICY
    }

    fn validate_and_encode_command(
        &self,
        admitted_document: &[u8],
        actor: &ActorId,
        command: &Self::Command,
        options: CommitOptions,
    ) -> Result<Change, String> {
        let mut document = load_document(admitted_document)?.with_actor(actor.clone());
        let before = project_document(&document)?;
        match command {
            TincanbanCommand::RenameWorkspace { title } => {
                let title = title.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace());
                if title.is_empty() {
                    return Err("Workspace name is required".into());
                }
                put_text(&mut document, &ROOT, "title", title)?;
            }
            TincanbanCommand::CreateItem {
                item_id,
                column_id,
                title,
                values,
                created_at_ms,
            } => create_item(
                &mut document,
                &before,
                item_id,
                column_id,
                title,
                values,
                *created_at_ms,
            )?,
        }
        let after = project_document(&document)?;
        validate_workspace_transition(WorkspaceRole::Editor, &before, &after)?;
        let hash = document
            .commit_with(options)
            .ok_or("Command produced no change")?;
        document
            .get_change_by_hash(&hash)
            .ok_or_else(|| "Command change is missing".into())
    }

    fn admission_content(&mut self) -> &mut dyn AdmissionContent {
        self.content = TincanbanContentPolicy::default();
        &mut self.content
    }

    fn allows_visitor_changes(&self) -> bool {
        true
    }

    fn project_state(&self, admitted_document: &[u8]) -> Result<Value, String> {
        project_document(&load_document(admitted_document)?)
    }

    fn referenced_blobs(
        &self,
        admitted_document: &[u8],
    ) -> Result<Option<Vec<BlobDescriptor>>, String> {
        let state = self.project_state(admitted_document)?;
        let Some(entities) = state["entities"].as_object() else {
            return Ok(Some(Vec::new()));
        };
        let mut files = BTreeMap::new();
        for entity in entities.values() {
            let keys: &[&str] = match entity["kind"].as_str() {
                Some("document") => &["file"],
                Some("artifact") => &["pdf", "sourceMarkdown"],
                _ => continue,
            };
            for key in keys {
                if let Ok(descriptor) =
                    serde_json::from_value::<BlobDescriptor>(entity[*key].clone())
                    && descriptor.validate().is_ok()
                {
                    files.insert(
                        (
                            descriptor.blob_id.clone(),
                            descriptor.size,
                            descriptor.name.clone(),
                            descriptor.media_type.clone(),
                        ),
                        descriptor,
                    );
                }
            }
        }
        Ok(Some(files.into_values().collect()))
    }

    /// Visitor projections keyed by configured board ID.
    fn public_projection(&self, admitted_document: &[u8]) -> Result<Option<Value>, String> {
        crate::board_projection::project_boards(&self.project_state(admitted_document)?)
    }
}

fn create_item(
    document: &mut AutoCommit,
    view: &Value,
    id: &str,
    column_id: &str,
    title: &str,
    values: &Map<String, Value>,
    created_at_ms: u64,
) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() || title.len() > 4096 {
        return Err("Item needs a title (up to 4096 bytes)".into());
    }
    let entities = view
        .get("entities")
        .and_then(Value::as_object)
        .ok_or("Invalid Tincanban entities")?;
    if id.is_empty() || id.len() > 512 || entities.contains_key(id) {
        return Err("Item ID is empty, oversized, or already present".into());
    }
    let column = entities
        .get(column_id)
        .filter(|entity| entity["kind"] == "column")
        .ok_or("Configured column is missing")?;
    let board_id = column
        .pointer("/placement/parentId")
        .and_then(Value::as_str)
        .ok_or("Column board is missing")?;
    if !entities
        .get(board_id)
        .is_some_and(|board| board["kind"] == "board")
    {
        return Err("Column parent is not a board".into());
    }
    let fields = values
        .iter()
        .map(|(field_id, value)| {
            let value = value.as_str().ok_or("Expected item text value")?;
            if !entities.get(field_id).is_some_and(|field| {
                field["kind"] == "field"
                    && field.pointer("/placement/parentId").and_then(Value::as_str)
                        == Some(board_id)
            }) {
                return Err("Item text value is outside the configured board fields");
            }
            Ok((field_id, value))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let created_at =
        time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(created_at_ms) * 1_000_000)
            .map_err(|error| error.to_string())?
            .format(time::macros::format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
            ))
            .map_err(|error| error.to_string())?;
    let (_, entities) = document
        .get(ROOT, "entities")
        .map_err(|error| error.to_string())?
        .ok_or("Missing Tincanban entities")?;
    let item = document
        .put_object(&entities, id, ObjType::Map)
        .map_err(|error| error.to_string())?;
    for (field, value) in [
        ("id", id),
        ("title", title),
        ("body", ""),
        ("createdAt", &created_at),
        ("updatedAt", &created_at),
    ] {
        put_text(document, &item, field, value)?;
    }
    document
        .put(&item, "archivedAt", ScalarValue::Null)
        .map_err(|error| error.to_string())?;
    let placement = document
        .put_object(&item, "placement", ObjType::Map)
        .map_err(|error| error.to_string())?;
    put_text(document, &placement, "parentId", column_id)?;
    put_text(document, &placement, "rank", &format!("{created_at_ms}/1"))?;
    let values = document
        .put_object(&item, "values", ObjType::Map)
        .map_err(|error| error.to_string())?;
    for (field_id, value) in fields {
        put_text(document, &values, field_id, value)?;
    }
    Ok(())
}

fn put_text(
    document: &mut AutoCommit,
    parent: &ObjId,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let text = document
        .put_object(parent, key, ObjType::Text)
        .map_err(|error| error.to_string())?;
    document
        .splice_text(&text, 0, 0, value)
        .map_err(|error| error.to_string())
}

fn load_document(bytes: &[u8]) -> Result<AutoCommit, String> {
    AutoCommit::load(bytes).map_err(|error| format!("Invalid Tincanban document: {error}"))
}

fn project_document(document: &AutoCommit) -> Result<Value, String> {
    serde_json::to_value(AutoSerde::from(document)).map_err(|error| error.to_string())
}
