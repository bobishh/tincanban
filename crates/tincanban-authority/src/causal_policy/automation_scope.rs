use std::collections::HashSet;

use meta_mesh_core::AutomationGrantScope;
use serde::{Deserialize, Deserializer, de::value::MapDeserializer};

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BoardAutomationScope {
    pub(super) version: u8,
    pub(super) board_id: String,
    pub(super) columns: AutomationColumns,
    pub(super) field_ids: Vec<String>,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum AutomationColumns {
    Jobs(JobColumns),
    PrivateTask { inbox: String },
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct JobColumns {
    pub(super) lead: String,
    #[serde(default, deserialize_with = "present_column")]
    pub(super) applied: Option<String>,
    pub(super) interview: String,
    pub(super) rejected: String,
}

// Old signed grants omit this key when there is no applied column.
fn present_column<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

impl BoardAutomationScope {
    pub(crate) fn read_public(scope: &AutomationGrantScope) -> Result<Self, String> {
        let board = Self::read(scope)?;
        if board.private_task() {
            return Err("Private tasks cannot publish".into());
        }
        Ok(board)
    }

    pub(super) fn private_task(&self) -> bool {
        matches!(self.columns, AutomationColumns::PrivateTask { .. })
    }

    pub(crate) fn board_id(&self) -> &str {
        &self.board_id
    }

    pub(crate) fn read(scope: &AutomationGrantScope) -> Result<Self, String> {
        let entries = scope
            .claims()
            .iter()
            .map(|(key, value)| (key.as_str(), value));
        let board = Self::deserialize(MapDeserializer::<_, serde_json::Error>::new(entries))
            .map_err(|_| "Invalid automation grant scope".to_owned())?;
        let mut fields = HashSet::new();
        let valid_columns = match &board.columns {
            AutomationColumns::PrivateTask { inbox } => {
                let valid_id = |id: &str| {
                    id.encode_utf16().count() <= 256
                        && id.chars().any(|c| !c.is_whitespace() && c != '\u{feff}')
                };
                valid_id(inbox)
                    && valid_id(&board.board_id)
                    && board.version == 1
                    && board.field_ids.is_empty()
                    && scope.membership.is_some()
                    && scope.service.is_none()
                    && scope.expires_at.is_none()
            }
            AutomationColumns::Jobs(job) => {
                let mut columns = HashSet::new();
                [&job.lead, &job.interview, &job.rejected]
                    .into_iter()
                    .chain(job.applied.as_ref())
                    .all(|id| !id.is_empty() && columns.insert(id))
            }
        };
        if !matches!(board.version, 1 | 2)
            || board.board_id.is_empty()
            || !valid_columns
            || board.field_ids.len() > 128
            || !board
                .field_ids
                .iter()
                .all(|id| !id.is_empty() && fields.insert(id))
        {
            return Err("Invalid automation grant scope".into());
        }
        Ok(board)
    }
}
