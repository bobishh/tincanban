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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AutomationColumns {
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
    pub(crate) fn board_id(&self) -> &str {
        &self.board_id
    }

    pub(crate) fn read(scope: &AutomationGrantScope) -> Result<Self, String> {
        let entries = scope
            .claims()
            .iter()
            .map(|(key, value)| (key.as_str(), value));
        let scope = Self::deserialize(MapDeserializer::<_, serde_json::Error>::new(entries))
            .map_err(|_| "Invalid automation grant scope".to_owned())?;
        let mut columns = HashSet::new();
        let mut fields = HashSet::new();
        let valid_columns = [
            &scope.columns.lead,
            &scope.columns.interview,
            &scope.columns.rejected,
        ]
        .into_iter()
        .chain(scope.columns.applied.as_ref())
        .all(|id| !id.is_empty() && columns.insert(id));
        if !matches!(scope.version, 1 | 2)
            || scope.board_id.is_empty()
            || !valid_columns
            || scope.field_ids.len() > 128
            || !scope
                .field_ids
                .iter()
                .all(|id| !id.is_empty() && fields.insert(id))
        {
            return Err("Invalid automation grant scope".into());
        }
        Ok(scope)
    }
}
