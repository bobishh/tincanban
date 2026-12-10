//! Visitor-visible content derived from a workspace document.
//! Signed publication and delivery policy are checked by the publication service.

use std::collections::{BTreeMap, HashSet};

use serde_json::{Map, Value, json};

use crate::public_projection::validate_public_projection;

pub(crate) fn project_boards(document: &Value) -> Result<Option<Value>, String> {
    let Some(entities) = document["entities"].as_object() else {
        return Ok(None);
    };
    let mut children = BTreeMap::<&str, Vec<&Value>>::new();
    for entity in entities.values() {
        if let Some(parent) = entity
            .pointer("/placement/parentId")
            .and_then(Value::as_str)
        {
            children.entry(parent).or_default().push(entity);
        }
    }
    let mut boards = Map::new();
    for (id, board) in entities {
        if board["kind"] == "board"
            && board["archivedAt"].is_null()
            && board["publicationOrigin"]
                .as_str()
                .is_some_and(|origin| !origin.is_empty())
        {
            boards.insert(id.clone(), project_board(board, &children)?);
        }
    }
    Ok((!boards.is_empty()).then_some(Value::Object(boards)))
}

type Children<'a> = BTreeMap<&'a str, Vec<&'a Value>>;

fn project_board(board: &Value, children: &Children<'_>) -> Result<Value, String> {
    let id = entity_id(board)?;
    let children_of_board = children.get(id).into_iter().flatten().copied();
    let columns = children_of_board
        .clone()
        .filter(|entity| entity["kind"] == "column" && entity["archivedAt"].is_null())
        .collect::<Vec<_>>();
    let fields = children_of_board
        .filter(|entity| entity["kind"] == "field" && entity["archivedAt"].is_null())
        .map(project_field)
        .collect::<Vec<_>>();
    let archive_column = columns
        .iter()
        .find(|column| {
            board
                .get("archiveColumnId")
                .map_or(column["archive"] == true, |archive| {
                    archive == &column["id"]
                })
        })
        .map(|column| entity_id(column))
        .transpose()?;
    let presentation = project_presentation(board, &columns, &fields, archive_column);
    let mut cards = Vec::new();
    let mut visited = HashSet::new();
    for column in &columns {
        let column_id = entity_id(column)?;
        let mut pending = Vec::new();
        enqueue_items(&mut pending, children, column_id, None);
        while let Some((item, parent, parent_visible)) = pending.pop() {
            let item_id = entity_id(item)?;
            if !visited.insert(item_id) {
                return Err("Public card hierarchy contains a cycle".into());
            }
            let archived = is_archived(item);
            let visible = parent_visible && !archived && Some(column_id) != archive_column;
            if visible {
                cards.push(project_card(item, parent, column_id, &fields));
            } else if let Some(archive) = archive_column.filter(|_| archived) {
                cards.push(project_card(item, None, archive, &fields));
            }
            enqueue_items(&mut pending, children, item_id, Some((item_id, visible)));
        }
    }
    let columns = columns
        .into_iter()
        .map(|column| {
            let mut output = project_positioned(column, &["color", "collapsible"]);
            if column["id"].as_str() == archive_column {
                output["archive"] = json!(true);
            }
            output
        })
        .collect::<Vec<_>>();
    let projection = json!({
        "kind": "tincanban-public-board", "version": 1,
        "board": {"id": id, "title": board["title"], "presentation": presentation},
        "columns": columns, "fields": fields, "cards": cards,
        "discussions": [], "files": []
    });
    validate_public_projection(&projection)?;
    Ok(projection)
}

fn entity_id(entity: &Value) -> Result<&str, String> {
    entity["id"]
        .as_str()
        .ok_or_else(|| "Missing public entity ID".into())
}

fn allowlist(value: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter()
        .filter_map(|&key| value.get(key).map(|value| (key.to_owned(), value.clone())))
        .collect()
}

fn project_positioned(entity: &Value, extra: &[&str]) -> Value {
    let mut output = allowlist(entity, &["id", "title"]);
    output.extend(allowlist(entity, extra));
    output.insert("rank".into(), entity["placement"]["rank"].clone());
    Value::Object(output)
}

fn project_field(field: &Value) -> Value {
    let mut output = project_positioned(field, &["valueType", "required", "format", "min", "max"]);
    let options = field["options"]
        .as_object()
        .into_iter()
        .flat_map(Map::values)
        .filter(|option| option["archivedAt"].is_null())
        .map(|option| allowlist(option, &["id", "title", "rank"]))
        .collect::<Vec<_>>();
    output["options"] = json!(options);
    output
}

fn project_presentation(
    board: &Value,
    columns: &[&Value],
    fields: &[Value],
    archive: Option<&str>,
) -> Value {
    let column_ids = columns
        .iter()
        .filter_map(|column| column["id"].as_str())
        .collect::<HashSet<_>>();
    let field_ids = fields
        .iter()
        .filter_map(|field| field["id"].as_str())
        .collect::<HashSet<_>>();
    let mut presentation = allowlist(board, &["entityName"]);
    presentation.insert("archiveColumnId".into(), json!(archive));
    if let Some(config) = board.get("cardPresentation") {
        let mut card = allowlist(config, &["openAfterSave"]);
        for key in ["titleFieldIds", "summaryFieldIds"] {
            if let Some(ids) = config[key].as_array() {
                card.insert(
                    key.into(),
                    json!(
                        ids.iter()
                            .filter(|id| id.as_str().is_some_and(|id| field_ids.contains(id)))
                            .collect::<Vec<_>>()
                    ),
                );
            }
        }
        if config["narrativeFieldId"]
            .as_str()
            .is_some_and(|id| field_ids.contains(id))
        {
            card.insert(
                "narrativeFieldId".into(),
                config["narrativeFieldId"].clone(),
            );
        }
        presentation.insert("cardPresentation".into(), Value::Object(card));
    }
    if let Some(bindings) = board["preset"]["bindings"].as_object() {
        let option_ids = fields
            .iter()
            .flat_map(|field| field["options"].as_array().into_iter().flatten())
            .filter_map(|option| option["id"].as_str())
            .collect::<HashSet<_>>();
        let mut preset = allowlist(&board["preset"], &["key", "version"]);
        let bindings = bindings
            .iter()
            .filter(|(_, value)| {
                value.as_str().is_some_and(|id| {
                    column_ids.contains(id) || field_ids.contains(id) || option_ids.contains(id)
                })
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect::<Map<_, _>>();
        preset.insert("bindings".into(), Value::Object(bindings));
        presentation.insert("preset".into(), Value::Object(preset));
    }
    if let Some(buttons) = board["cardStageButtons"].as_array() {
        let buttons = buttons
            .iter()
            .filter(|button| {
                button["columnId"]
                    .as_str()
                    .is_some_and(|id| column_ids.contains(id))
            })
            .map(|button| allowlist(button, &["columnId", "label"]))
            .collect::<Vec<_>>();
        presentation.insert("cardStageButtons".into(), json!(buttons));
    }
    if let Some(policy) = board.get("cardAgingPolicy") {
        presentation.insert(
            "cardAgingPolicy".into(),
            json!({
                "version": policy["version"],
                "thresholds": allowlist(&policy["thresholds"], &["watch", "aged", "overdue"])
            }),
        );
    }
    Value::Object(presentation)
}

fn enqueue_items<'a>(
    pending: &mut Vec<(&'a Value, Option<&'a str>, bool)>,
    children: &Children<'a>,
    parent_id: &str,
    parent: Option<(&'a str, bool)>,
) {
    let (parent, visible) = parent.map_or((None, true), |(id, visible)| (Some(id), visible));
    pending.extend(
        children
            .get(parent_id)
            .into_iter()
            .flatten()
            .rev()
            .filter(|entity| entity.get("kind").is_none() && entity["body"].is_string())
            .map(|&item| (item, parent, visible)),
    );
}

fn is_archived(item: &Value) -> bool {
    if let Some(lifecycle) = item["lifecycle"].as_object() {
        return lifecycle
            .get("state")
            .is_some_and(|state| state == "archived");
    }
    if let Some(lifecycle) = item["lifecycle"].as_str()
        && let Ok(record) = serde_json::from_str::<Value>(lifecycle)
    {
        return record["state"] == "archived";
    }
    item["archivedAt"]
        .as_str()
        .is_some_and(|time| !time.is_empty())
}

fn project_card(item: &Value, parent: Option<&str>, column: &str, fields: &[Value]) -> Value {
    let mut card = project_positioned(item, &["body", "createdAt", "updatedAt", "lastActivityAt"]);
    card["parentId"] = json!(parent);
    card["columnId"] = json!(column);
    let values = fields
        .iter()
        .filter_map(|field| {
            let id = field["id"].as_str()?;
            let value = item["values"].get(id)?;
            let valid = value.is_null()
                || match field["valueType"].as_str() {
                    Some("number") => value.is_number(),
                    Some("boolean") => value.is_boolean(),
                    Some("select") => field["options"]
                        .as_array()?
                        .iter()
                        .any(|option| &option["id"] == value),
                    _ => value.is_string(),
                };
            valid.then(|| (id.to_owned(), value.clone()))
        })
        .collect::<Map<_, _>>();
    card["values"] = Value::Object(values);
    card
}
