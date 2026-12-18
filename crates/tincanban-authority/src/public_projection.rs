//! Readable Tincanban projections and the operations Automation may publish.

use std::collections::{HashMap, HashSet};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

pub struct PublicProjectionFile<'a> {
    pub sha256: &'a str,
    pub byte_length: u64,
    pub media_type: &'a str,
    pub filename: &'a str,
}

/// Read the file metadata needed by a storage consumer.
pub fn public_projection_files(value: &Value) -> Result<Vec<PublicProjectionFile<'_>>, String> {
    value["files"]
        .as_array()
        .ok_or("Public file manifest unavailable")?
        .iter()
        .map(|file| {
            Ok(PublicProjectionFile {
                sha256: file["sha256"]
                    .as_str()
                    .ok_or("Invalid public attachment digest")?,
                byte_length: file["byteLength"]
                    .as_u64()
                    .ok_or("Invalid public file manifest")?,
                media_type: file["mediaType"]
                    .as_str()
                    .ok_or("Invalid public file media type")?,
                filename: file["fileName"]
                    .as_str()
                    .ok_or("Invalid public file name")?,
            })
        })
        .collect()
}

/// Preserve referenced files even when reading an old or damaged publication record.
pub fn public_projection_file_digests(value: &Value) -> impl Iterator<Item = &str> {
    value["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|file| file["sha256"].as_str())
}

pub fn validate_public_projection_for_board(value: &Value, board_id: &str) -> Result<(), String> {
    validate_public_projection(value)?;
    if value["board"]["id"] != board_id {
        return Err("Publication board ID does not match route".into());
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn exact_keys(value: &Value, expected: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
    })
}
fn exact_keys_with_optional(value: &Value, required: &[&str], optional: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        required.iter().all(|key| object.contains_key(*key))
            && object
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    })
}

fn public_string(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.encode_utf16().count() <= max)
}
fn valid_public_avatar_data(value: &Value) -> bool {
    let Some(data) = value.as_str() else {
        return false;
    };
    let Some((mime, encoded)) = data.split_once(",") else {
        return false;
    };
    if data.len() > 22_000 || !matches!(mime, "data:image/webp;base64" | "data:image/jpeg;base64") {
        return false;
    }
    let Ok(bytes) = STANDARD.decode(encoded) else {
        return false;
    };
    if bytes.len() > 16 * 1024 {
        return false;
    }
    if mime == "data:image/webp;base64" {
        bytes.len() >= 30 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
    } else {
        bytes.len() >= 4 && bytes[0..2] == [0xff, 0xd8] && bytes[bytes.len() - 2..] == [0xff, 0xd9]
    }
}
fn public_rank(value: &Value) -> bool {
    let Some(rank) = value.as_str().filter(|rank| rank.len() <= 128) else {
        return false;
    };
    let Some((numerator, denominator)) = rank.split_once('/') else {
        return false;
    };
    if denominator.contains('/') {
        return false;
    }
    let (Ok(numerator), Ok(denominator)) = (numerator.parse::<i128>(), denominator.parse::<i128>())
    else {
        return false;
    };
    if denominator <= 0 {
        return false;
    }
    let mut left = numerator.unsigned_abs();
    let mut right = denominator as u128;
    while right != 0 {
        let next = left % right;
        left = right;
        right = next;
    }
    if numerator == 0 {
        denominator == 1
    } else {
        left == 1
    }
}
fn validate_public_presentation(
    value: &Value,
    columns: &HashSet<String>,
    visible_ids: &HashSet<String>,
) -> Result<(), String> {
    if !exact_keys_with_optional(
        value,
        &[],
        &[
            "entityName",
            "archiveColumnId",
            "preset",
            "cardStageButtons",
            "cardAgingPolicy",
            "cardPresentation",
        ],
    ) || value
        .get("entityName")
        .is_some_and(|name| !public_string(name, 100) || name.as_str().unwrap_or("").is_empty())
    {
        return Err("Invalid public presentation".into());
    }
    if value
        .get("archiveColumnId")
        .is_some_and(|id| !id.is_null() && !id.as_str().is_some_and(|id| columns.contains(id)))
    {
        return Err("Invalid public archive column binding".into());
    }
    if let Some(config) = value.get("cardPresentation") {
        if !exact_keys_with_optional(
            config,
            &[],
            &[
                "openAfterSave",
                "titleFieldIds",
                "summaryFieldIds",
                "narrativeFieldId",
            ],
        ) || config
            .get("openAfterSave")
            .is_some_and(|flag| !flag.is_boolean())
        {
            return Err("Invalid public card presentation".into());
        }
        for key in ["titleFieldIds", "summaryFieldIds"] {
            if let Some(value) = config.get(key) {
                let ids = value
                    .as_array()
                    .filter(|ids| ids.len() <= 200)
                    .ok_or("Invalid public card field list")?;
                if ids
                    .iter()
                    .any(|id| !id.as_str().is_some_and(|id| visible_ids.contains(id)))
                {
                    return Err("Public card field is outside publication".into());
                }
            }
        }
        if config
            .get("narrativeFieldId")
            .is_some_and(|id| !id.as_str().is_some_and(|id| visible_ids.contains(id)))
        {
            return Err("Public narrative field is outside publication".into());
        }
    }
    if let Some(preset) = value.get("preset").filter(|preset| !preset.is_null()) {
        if !exact_keys(preset, &["key", "version", "bindings"])
            || !preset["key"]
                .as_str()
                .is_some_and(|key| !key.is_empty() && key.encode_utf16().count() <= 128)
            || preset["version"] != 1
        {
            return Err("Invalid public preset".into());
        }
        let bindings = preset["bindings"]
            .as_object()
            .ok_or("Invalid public bindings")?;
        if bindings.iter().any(|(key, id)| {
            key.encode_utf16().count() > 128
                || !id.as_str().is_some_and(|id| visible_ids.contains(id))
        }) {
            return Err("Public binding is outside publication".into());
        }
    }
    if let Some(buttons) = value.get("cardStageButtons") {
        let buttons = buttons
            .as_array()
            .filter(|buttons| buttons.len() <= 100)
            .ok_or("Invalid public stage buttons")?;
        if buttons.iter().any(|button| {
            !exact_keys_with_optional(button, &["columnId"], &["label"])
                || !button["columnId"]
                    .as_str()
                    .is_some_and(|id| columns.contains(id))
                || button.get("label").is_some_and(|label| {
                    !public_string(label, 4096) || label.as_str().unwrap_or("").is_empty()
                })
        }) {
            return Err("Invalid public stage button".into());
        }
    }
    if let Some(policy) = value.get("cardAgingPolicy") {
        if !exact_keys(policy, &["version", "thresholds"])
            || policy["version"] != 1
            || !exact_keys(&policy["thresholds"], &["watch", "aged", "overdue"])
        {
            return Err("Invalid public card aging".into());
        }
        let t = &policy["thresholds"];
        let (Some(watch), Some(aged), Some(overdue)) = (
            t["watch"].as_u64(),
            t["aged"].as_u64(),
            t["overdue"].as_u64(),
        ) else {
            return Err("Invalid public card aging thresholds".into());
        };
        if watch == 0 || watch >= aged || aged >= overdue {
            return Err("Invalid public card aging thresholds".into());
        }
    }
    Ok(())
}

fn automation_board_entities(projection: &Value) -> Result<Value, String> {
    let board = projection
        .get("board")
        .and_then(Value::as_object)
        .ok_or("Invalid public board for automation")?;
    let board_id = board
        .get("id")
        .and_then(Value::as_str)
        .ok_or("Invalid public board for automation")?;
    let archive_column = board
        .get("presentation")
        .and_then(|presentation| presentation.get("archiveColumnId"))
        .filter(|value| !value.is_null());
    let mut entities = serde_json::Map::new();
    entities.insert(
        board_id.to_owned(),
        json!({"id":board_id,"kind":"board","archivedAt":null,
            "archiveColumnId":archive_column.cloned().unwrap_or(Value::Null)}),
    );
    for column in projection["columns"]
        .as_array()
        .ok_or("Invalid public board columns for automation")?
    {
        let id = column["id"]
            .as_str()
            .ok_or("Invalid public column for automation")?;
        entities.insert(
            id.to_owned(),
            json!({"id":id,"kind":"column","archivedAt":null,
                "placement":{"parentId":board_id,"rank":column["rank"]}}),
        );
    }
    for field in projection["fields"]
        .as_array()
        .ok_or("Invalid public board fields for automation")?
    {
        let id = field["id"]
            .as_str()
            .ok_or("Invalid public field for automation")?;
        entities.insert(
            id.to_owned(),
            json!({"id":id,"kind":"field",
                "placement":{"parentId":board_id,"rank":field["rank"]}}),
        );
    }
    for card in projection["cards"]
        .as_array()
        .ok_or("Invalid public board cards for automation")?
    {
        let id = card["id"]
            .as_str()
            .ok_or("Invalid public card for automation")?;
        let column_id = card["columnId"]
            .as_str()
            .ok_or("Invalid public card column for automation")?;
        let parent = card["parentId"].as_str().unwrap_or(column_id);
        let is_archived = archive_column.is_some_and(|archive| archive.as_str() == Some(column_id));
        entities.insert(
            id.to_owned(),
            json!({"id":id,"title":card["title"],"body":card["body"],
                "values":card["values"],"archivedAt":if is_archived {json!("public-archive")} else {Value::Null},
                "placement":{"parentId":parent,"rank":card["rank"]}}),
        );
    }
    Ok(json!({"entities":entities}))
}

/// Verify that the signed scope can authorize public deliveries for this board.
pub fn validate_automation_publication_scope(
    scope: &meta_mesh_core::AutomationGrantScope,
    board_id: &str,
    now_ms: i128,
) -> Result<(), String> {
    let board_scope = crate::causal_policy::BoardAutomationScope::read_public(scope)?;
    if scope.service.is_some() || scope.is_expired_at(now_ms) || board_scope.board_id() != board_id
    {
        return Err("Invalid public Automation scope".into());
    }
    Ok(())
}

/// Verify that a delegated writer stays within its signed Automation grant.
pub fn validate_automation_publication_delta(
    before: &Value,
    after: &Value,
    board_id: &str,
    scope: &meta_mesh_core::AutomationGrantScope,
) -> Result<(), String> {
    for key in ["board", "columns", "fields", "discussions", "files"] {
        if before.get(key) != after.get(key) {
            return Err(format!("Automation cannot change public {key}"));
        }
    }
    if before["board"]["id"] != board_id || after["board"]["id"] != board_id {
        return Err("Automation board does not match delivery policy".into());
    }
    let scope = crate::causal_policy::BoardAutomationScope::read_public(scope)?;
    let before_entities = automation_board_entities(before)?;
    let after_entities = automation_board_entities(after)?;
    crate::causal_policy::validate_automation_board_transitions(
        &before_entities,
        &after_entities,
        &scope,
    )
}

/// Check the exact visitor projection, its references and its size limits.
pub fn validate_public_projection(value: &Value) -> Result<(), String> {
    if !exact_keys_with_optional(
        value,
        &[
            "kind",
            "version",
            "board",
            "columns",
            "fields",
            "cards",
            "discussions",
            "files",
        ],
        &["discussionAuthors"],
    ) || value["kind"] != "tincanban-public-board"
        || value["version"] != 1
        || !exact_keys_with_optional(&value["board"], &["id", "title"], &["presentation"])
        || !valid_id(value["board"]["id"].as_str().unwrap_or(""))
        || !public_string(&value["board"]["title"], 4096)
    {
        return Err("Invalid public projection envelope".into());
    }
    let columns = value["columns"]
        .as_array()
        .ok_or("Invalid public columns")?;
    let fields = value["fields"].as_array().ok_or("Invalid public fields")?;
    let cards = value["cards"].as_array().ok_or("Invalid public cards")?;
    if columns.len() > 100 || fields.len() > 200 || cards.len() > 5000 {
        return Err("Public projection collection limit exceeded".into());
    }
    let mut ids = HashSet::new();
    ids.insert(value["board"]["id"].as_str().unwrap().to_owned());
    let mut author_ids = HashSet::new();
    if let Some(authors) = value.get("discussionAuthors") {
        let authors = authors
            .as_array()
            .ok_or("Invalid public discussion authors")?;
        if authors.len() > 128 {
            return Err("Public projection collection limit exceeded".into());
        }
        for author in authors {
            if !exact_keys_with_optional(author, &["id"], &["avatarData"])
                || !valid_id(author["id"].as_str().unwrap_or(""))
                || !author_ids.insert(author["id"].as_str().unwrap().to_owned())
                || !ids.insert(author["id"].as_str().unwrap().to_owned())
                || author
                    .get("avatarData")
                    .is_some_and(|avatar| !valid_public_avatar_data(avatar))
            {
                return Err("Invalid public discussion author".into());
            }
        }
    }
    let mut column_ids = HashSet::new();
    let mut archive_column_ids = HashSet::new();
    for column in columns {
        if !exact_keys_with_optional(
            column,
            &["id", "title", "rank"],
            &["color", "collapsible", "archive"],
        ) || column.get("color").is_some_and(|color| {
            !color.as_str().is_some_and(|color| {
                color.len() == 7
                    && color.starts_with('#')
                    && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        }) || column
            .get("collapsible")
            .is_some_and(|value| !value.is_boolean())
            || column.get("archive").is_some_and(|value| value != true)
            || !valid_id(column["id"].as_str().unwrap_or(""))
            || !public_string(&column["title"], 4096)
            || !public_rank(&column["rank"])
            || !ids.insert(column["id"].as_str().unwrap().to_owned())
        {
            return Err("Invalid or duplicate public column".into());
        }
        let id = column["id"].as_str().unwrap().to_owned();
        if column.get("archive") == Some(&Value::Bool(true)) {
            archive_column_ids.insert(id.clone());
        }
        column_ids.insert(id);
    }
    if archive_column_ids.len() > 1 {
        return Err("Public projection has multiple archive columns".into());
    }
    let mut field_ids = HashSet::new();
    let mut field_definitions: HashMap<String, (String, HashSet<String>)> = HashMap::new();
    for field in fields {
        if !exact_keys_with_optional(
            field,
            &["id", "title", "valueType", "required", "rank", "options"],
            &["min", "max", "format"],
        ) || ["min", "max"].iter().any(|key| {
            field.get(*key).is_some_and(|value| {
                !value.is_null() && !value.as_f64().is_some_and(f64::is_finite)
            })
        }) || !valid_id(field["id"].as_str().unwrap_or(""))
            || !public_string(&field["title"], 4096)
            || !public_rank(&field["rank"])
            || !field["required"].is_boolean()
            || !ids.insert(field["id"].as_str().unwrap().to_owned())
        {
            return Err("Invalid or duplicate public field".into());
        }
        let value_type = field["valueType"].as_str().unwrap_or("");
        if ![
            "text", "url", "date", "datetime", "boolean", "number", "select",
        ]
        .contains(&value_type)
        {
            return Err("Invalid public field type".into());
        }
        if let Some(format) = field.get("format") {
            if value_type != "text"
                || !matches!(
                    format.as_str(),
                    Some("plain" | "markdown" | "json" | "code")
                )
            {
                return Err("Invalid public text field format".into());
            }
        }
        let options = field["options"]
            .as_array()
            .ok_or("Invalid public field options")?;
        if options.len() > 200 || value_type != "select" && !options.is_empty() {
            return Err("Invalid public field options".into());
        }
        let mut options_seen = HashSet::new();
        for option in options {
            if !exact_keys(option, &["id", "title", "rank"])
                || !valid_id(option["id"].as_str().unwrap_or(""))
                || !public_string(&option["title"], 4096)
                || !public_rank(&option["rank"])
                || !ids.insert(option["id"].as_str().unwrap().to_owned())
                || !options_seen.insert(option["id"].as_str().unwrap().to_owned())
            {
                return Err("Invalid or duplicate public field option".into());
            }
        }
        field_definitions.insert(
            field["id"].as_str().unwrap().to_owned(),
            (value_type.to_owned(), options_seen),
        );
        field_ids.insert(field["id"].as_str().unwrap().to_owned());
    }
    if let Some(presentation) = value["board"].get("presentation") {
        let mut presentation_ids = ids.clone();
        presentation_ids.remove(value["board"]["id"].as_str().unwrap());
        validate_public_presentation(presentation, &column_ids, &presentation_ids)?;
    }
    let archive_column_binding = value["board"]["presentation"].get("archiveColumnId");
    match (archive_column_binding, archive_column_ids.iter().next()) {
        (Some(Value::String(id)), Some(marker)) if id == marker => {}
        (None, None) | (Some(Value::Null), None) => {}
        _ => return Err("Public archive column binding is inconsistent".into()),
    }
    let mut cards_seen: HashMap<String, (Option<String>, String)> = HashMap::new();
    for card in cards {
        if !exact_keys_with_optional(
            card,
            &[
                "id", "parentId", "columnId", "title", "body", "values", "rank",
            ],
            &["createdAt", "updatedAt", "lastActivityAt"],
        ) || ["createdAt", "updatedAt", "lastActivityAt"]
            .iter()
            .any(|key| {
                card.get(*key)
                    .is_some_and(|value| !public_string(value, 128))
            })
            || !valid_id(card["id"].as_str().unwrap_or(""))
            || !valid_id(card["columnId"].as_str().unwrap_or(""))
            || !column_ids.contains(card["columnId"].as_str().unwrap_or(""))
            || !public_string(&card["title"], 4096)
            || !public_string(&card["body"], 200_000)
            || !public_rank(&card["rank"])
            || !ids.insert(card["id"].as_str().unwrap().to_owned())
        {
            return Err("Invalid or duplicate public card".into());
        }
        let parent = match &card["parentId"] {
            Value::Null => None,
            Value::String(value) if valid_id(value) => Some(value.clone()),
            _ => return Err("Invalid public card parent".into()),
        };
        if archive_column_ids.contains(card["columnId"].as_str().unwrap()) && parent.is_some() {
            return Err("Archived public cards must be roots".into());
        }
        let values = card["values"]
            .as_object()
            .ok_or("Invalid public card values")?;
        if values.len() > field_ids.len()
            || values.iter().any(|(key, value)| {
                let Some((kind, options)) = field_definitions.get(key) else {
                    return true;
                };
                if value.is_null() {
                    return false;
                }
                match kind.as_str() {
                    "number" => value.as_number().is_none_or(|number| {
                        number.as_f64().is_none_or(|number| !number.is_finite())
                    }),
                    "boolean" => !value.is_boolean(),
                    "select" => value
                        .as_str()
                        .is_none_or(|option| !options.contains(option)),
                    _ => !value
                        .as_str()
                        .is_some_and(|text| text.encode_utf16().count() <= 200_000),
                }
            })
        {
            return Err("Invalid public card field values".into());
        }
        cards_seen.insert(
            card["id"].as_str().unwrap().to_owned(),
            (parent, card["columnId"].as_str().unwrap().to_owned()),
        );
    }
    for (card_id, (_, column)) in &cards_seen {
        let mut seen = HashSet::new();
        let mut current = Some(card_id.as_str());
        while let Some(id) = current {
            if !seen.insert(id) {
                return Err("Public card hierarchy contains a cycle".into());
            }
            current = cards_seen.get(id).and_then(|(parent, parent_column)| {
                if parent_column != column {
                    Some("__cross_column__")
                } else {
                    parent.as_deref()
                }
            });
            if current == Some("__cross_column__") {
                return Err("Public card parent is in another column".into());
            }
            if current.is_some_and(|id| !cards_seen.contains_key(id)) {
                return Err("Public card parent is missing".into());
            }
        }
    }
    let discussions = value["discussions"]
        .as_array()
        .ok_or("Invalid public discussions")?;
    let files = value["files"].as_array().ok_or("Invalid public files")?;
    if discussions.len() > 2000 || files.len() > 500 {
        return Err("Public projection collection limit exceeded".into());
    }
    let mut total_file_bytes = 0u64;
    let mut discussion_ids = HashSet::new();
    let mut discussion_author_ids = HashSet::new();
    let mut discussion_threads: HashMap<String, (String, Option<String>)> = HashMap::new();
    for discussion in discussions {
        if !exact_keys_with_optional(
            discussion,
            &[
                "id",
                "threadId",
                "replyTo",
                "targets",
                "author",
                "createdAt",
                "body",
            ],
            &["authorId"],
        ) || !valid_id(discussion["id"].as_str().unwrap_or(""))
            || !ids.insert(discussion["id"].as_str().unwrap().to_owned())
            || !valid_id(discussion["threadId"].as_str().unwrap_or(""))
            || !public_string(&discussion["author"], 500)
            || !public_string(&discussion["createdAt"], 128)
            || !public_string(&discussion["body"], 8000)
            || discussion
                .get("authorId")
                .is_some_and(|author| !author.as_str().is_some_and(|id| valid_id(id)))
        {
            return Err("Invalid public discussion".into());
        }
        if let Some(author_id) = discussion["authorId"].as_str() {
            discussion_author_ids.insert(author_id.to_owned());
        }
        if !discussion["replyTo"].is_null()
            && !valid_id(discussion["replyTo"].as_str().unwrap_or(""))
        {
            return Err("Invalid public discussion reply".into());
        }
        let targets = discussion["targets"]
            .as_array()
            .filter(|targets| !targets.is_empty() && targets.len() <= 8)
            .ok_or("Invalid public discussion targets")?;
        for target in targets {
            let Some(target_type) = target["type"].as_str() else {
                return Err("Invalid public discussion target".into());
            };
            let valid = match target_type {
                "board" => {
                    exact_keys(target, &["type", "id"]) && target["id"] == value["board"]["id"]
                }
                "card" => {
                    exact_keys(target, &["type", "id"])
                        && cards_seen.contains_key(target["id"].as_str().unwrap_or(""))
                }
                "field" => {
                    exact_keys(target, &["type", "id", "cardId"])
                        && field_ids.contains(target["id"].as_str().unwrap_or(""))
                        && target
                            .get("cardId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| cards_seen.contains_key(id))
                }
                _ => false,
            };
            if !valid {
                return Err("Public discussion target is outside this board".into());
            }
        }
        discussion_ids.insert(discussion["id"].as_str().unwrap().to_owned());
        discussion_threads.insert(
            discussion["id"].as_str().unwrap().to_owned(),
            (
                discussion["threadId"].as_str().unwrap().to_owned(),
                discussion["replyTo"].as_str().map(str::to_owned),
            ),
        );
    }
    if author_ids
        .iter()
        .any(|id| !discussion_author_ids.contains(id))
    {
        return Err("Public discussion author metadata is not referenced".into());
    }
    for discussion in discussions {
        if discussion["replyTo"]
            .as_str()
            .is_some_and(|id| !discussion_ids.contains(id))
        {
            return Err("Public discussion reply is missing".into());
        }
        let id = discussion["id"].as_str().unwrap();
        let thread = discussion["threadId"].as_str().unwrap();
        let parent = discussion["replyTo"].as_str();
        let root = discussion_threads.get(thread);
        if parent.is_none() && id != thread
            || root.is_none_or(|(root_thread, root_parent)| {
                root_thread != thread || root_parent.is_some()
            })
            || parent.is_some_and(|parent_id| {
                discussion_threads
                    .get(parent_id)
                    .is_none_or(|(parent_thread, _)| parent_thread != thread)
            })
        {
            return Err("Invalid public discussion thread structure".into());
        }
        let mut seen = HashSet::new();
        let mut current = Some(id);
        while let Some(message_id) = current {
            if !seen.insert(message_id) {
                return Err("Public discussion reply cycle".into());
            }
            current = discussion_threads
                .get(message_id)
                .and_then(|(_, parent_id)| parent_id.as_deref());
        }
    }
    let mut file_ids = HashSet::new();
    for file in files {
        if !exact_keys(
            file,
            &[
                "id",
                "parentId",
                "title",
                "fileName",
                "mediaType",
                "byteLength",
                "sha256",
            ],
        ) || !valid_id(file["id"].as_str().unwrap_or(""))
            || !ids.insert(file["id"].as_str().unwrap().to_owned())
            || !valid_id(file["parentId"].as_str().unwrap_or(""))
            || file["parentId"] != value["board"]["id"]
                && !cards_seen.contains_key(file["parentId"].as_str().unwrap_or(""))
            || !public_string(&file["title"], 4096)
            || !public_string(&file["fileName"], 512)
            || !public_string(&file["mediaType"], 256)
            || !file["byteLength"]
                .as_u64()
                .is_some_and(|size| size <= 16 * 1024 * 1024)
            || !file["sha256"].as_str().is_some_and(|hash| {
                hash.len() == 43
                    && hash
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
            || !file_ids.insert(file["id"].as_str().unwrap().to_owned())
        {
            return Err("Invalid public attachment manifest".into());
        }
        total_file_bytes = total_file_bytes
            .checked_add(file["byteLength"].as_u64().unwrap_or(u64::MAX))
            .ok_or("Public attachment total exceeds limit")?;
        if total_file_bytes > 64 * 1024 * 1024 {
            return Err("Public attachment total exceeds limit".into());
        }
    }
    Ok(())
}
