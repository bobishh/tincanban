//! Tincanban content rules applied to signed workspace changes and public deltas.

use std::{
    collections::{BTreeSet, HashMap},
    ops::Deref,
};

use automerge::{
    AutoCommit, Automerge, Change, ChangeHash, ObjId, Prop, ROOT, ReadDoc, ScalarValue,
    hydrate::Value as HydratedValue,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD as BASE64, URL_SAFE_NO_PAD},
};
use sha2::{Digest, Sha256};

use meta_mesh_core::causal_admission::{
    AdmissionContent, CausalAdmissionExtension, CausalAdmissionInput, CausalAdmissionPlan,
    CausalContentChange, CausalQuarantine, ChangeNode, VerifiedAdmissionFrontier,
    evaluate_causal_history, evaluate_from_frontier, extension_not_applicable,
};
use meta_mesh_core::history_baseline::VerifiedReceivedHistoryBaseline;
use meta_mesh_core::history_preparation::{
    HistoryPolicyVersions, HistoryPreparationSigner, VerifiedHistoryPreparation,
    prepare_workspace_history_with_content,
};
use meta_mesh_core::{
    AutomationGrantScope, AutomationMembershipBinding, AutomationServiceBinding,
    IncomingWorkspaceChangeAuthorization, WorkspaceRole,
};

mod automation_scope;
use automation_scope::AutomationColumns;
pub(crate) use automation_scope::BoardAutomationScope;

/// Identifiers used by existing Tincanban archive attestations.
pub const HISTORY_POLICY: HistoryPolicyVersions<'static> = HistoryPolicyVersions {
    current: "mesh-causal-admission@4",
    compatible: &[
        "mesh-causal-admission@1",
        "mesh-causal-admission@2",
        "mesh-causal-admission@3",
    ],
};

pub fn evaluate(input: CausalAdmissionInput) -> Result<CausalAdmissionPlan, String> {
    evaluate_causal_history(input, &mut TincanbanContentPolicy::default())
}

pub fn evaluate_frontier(
    frontier: VerifiedAdmissionFrontier,
    input: CausalAdmissionInput,
) -> Result<CausalAdmissionExtension, String> {
    evaluate_from_frontier(frontier, input, &mut TincanbanContentPolicy::default())
}

pub fn prepare_history(
    source: CausalAdmissionInput,
    signer: HistoryPreparationSigner,
    basis: Option<&VerifiedReceivedHistoryBaseline>,
) -> Result<VerifiedHistoryPreparation, String> {
    prepare_workspace_history_with_content(
        source,
        signer,
        basis,
        HISTORY_POLICY,
        &mut TincanbanContentPolicy::default(),
    )
}

pub fn admit_tail(
    basis: &VerifiedReceivedHistoryBaseline,
    input: CausalAdmissionInput,
) -> Result<CausalAdmissionPlan, String> {
    basis.admit_tail_with_content(
        input,
        HISTORY_POLICY,
        &mut TincanbanContentPolicy::default(),
    )
}

#[derive(Debug, Clone)]
struct AutomationEffect {
    item_id: String,
    moved: bool,
}

#[derive(PartialEq, Eq)]
struct ReceivedAutomationScope {
    board: BoardAutomationScope,
    expires_at: Option<u64>,
    service: Option<AutomationServiceBinding>,
    membership: Option<AutomationMembershipBinding>,
}

#[derive(Default)]
pub(crate) struct TincanbanContentPolicy {
    extending: bool,
    touched_application_sources: bool,
    application_source_creations: HashMap<String, (Vec<String>, Option<ObjId>)>,
    entities_map_rebindings: HashMap<String, ObjId>,
    automation_scopes: HashMap<String, ReceivedAutomationScope>,
    automation_effects: HashMap<String, AutomationEffect>,
}

impl TincanbanContentPolicy {
    fn content_rejection(
        &mut self,
        mut change: CausalContentChange<'_>,
        automation_scope: Option<&BoardAutomationScope>,
    ) -> Result<Option<String>, String> {
        let role = change.role;
        let workspace_id = change.workspace_id;
        let person_id = change.person_id;
        let (raw, op) = change.document_and_change()?;
        if role == WorkspaceRole::Editor
            && !op.deps().is_empty()
            && editor_changes_board_settings(raw, op)?
        {
            return Ok(Some("Only the owner can edit board structure".into()));
        }
        let touched = touched_entity_ids(raw, op);
        if automation_scope.is_some_and(BoardAutomationScope::private_task)
            && !touched.as_ref().is_some_and(|ids| ids.len() == 1)
        {
            return Ok(Some("Private task must write only its new item".into()));
        }
        if matches!(role, WorkspaceRole::Owner | WorkspaceRole::Editor) {
            if let Some(reason) =
                entity_change_rejection(raw, op, touched.as_ref(), role, person_id)?
            {
                return Ok(Some(reason.into()));
            }
        }
        let previous_entities_id = workspace_entities_map_rebound(raw, op);
        let may_touch_sources = may_change_application_sources(raw, op, touched.as_ref());
        if let Some(previous_entities_id) = previous_entities_id {
            if self.extending {
                return Err(extension_not_applicable(
                    "workspace entity-map replacement requires full admission",
                ));
            }
            self.entities_map_rebindings
                .insert(change.hash().to_owned(), previous_entities_id);
        }
        let mut source_views = None;
        let source_result = if may_touch_sources {
            self.touched_application_sources = true;
            match change.roots() {
                Ok((before, after)) => {
                    let result = application_source_change_allowed(
                        &before,
                        &after,
                        role,
                        workspace_id,
                        automation_scope,
                    );
                    source_views = Some((before, after));
                    result
                }
                Err(_) => Err("Application source change views are unavailable"),
            }
        } else {
            Ok(Vec::new())
        };
        if let Ok(created_ids) = &source_result {
            if !created_ids.is_empty() {
                let (raw, op) = change.document_and_change()?;
                let entities_id = workspace_entities_object_at_frontier(raw, op.hash());
                self.application_source_creations
                    .insert(change.hash().to_owned(), (created_ids.clone(), entities_id));
            }
        }
        Ok(if let Err(reason) = source_result {
            Some(reason.into())
        } else if role == WorkspaceRole::Editor && change.change().deps().is_empty() {
            Some("Editors cannot create the initial workspace change".into())
        } else if role == WorkspaceRole::Automation {
            match automation_scope {
                Some(scope) => {
                    let views = source_views.map(Ok).unwrap_or_else(|| change.roots());
                    let effect = views
                        .map_err(|_| "Automation change views are unavailable")
                        .and_then(|(prior, next)| {
                            automation_transition_allowed(&prior, &next, scope)
                        });
                    match effect {
                        Ok(effect) => {
                            self.automation_effects
                                .insert(change.hash().to_owned(), effect);
                            None
                        }
                        Err(reason) => Some(reason.into()),
                    }
                }
                None => Some("Automation grant scope is missing".into()),
            }
        } else {
            None
        })
    }

    fn quarantine_source_conflicts(
        &mut self,
        raw: Option<&Automerge>,
        quarantine: &mut CausalQuarantine<'_>,
    ) -> Result<(), String> {
        let conflicted_sources = if self.application_source_creations.is_empty()
            && !(self.extending && self.touched_application_sources)
        {
            BTreeSet::new()
        } else {
            raw.map(application_source_conflicts).unwrap_or_default()
        };
        if self.extending && !conflicted_sources.is_empty() {
            return Err(extension_not_applicable(
                "application-source conflict can reclassify the admitted prefix",
            ));
        }
        for (hash, (created_ids, _)) in &self.application_source_creations {
            if created_ids.iter().any(|id| conflicted_sources.contains(id)) {
                quarantine.exclude(
                    hash,
                    "Concurrent application source creation conflicts on the same record id".into(),
                );
            }
        }
        for (hash, previous_entities_id) in self.entities_map_rebindings.drain() {
            let rebind_conflicts_with_source = self
                .application_source_creations
                .values()
                .any(|(_, source_base_id)| source_base_id.as_ref() == Some(&previous_entities_id));
            if rebind_conflicts_with_source {
                quarantine.exclude(
                    &hash,
                    "Workspace entities map rebind conflicts with an application source created from that map".into(),
                );
            }
        }
        Ok(())
    }

    fn quarantine_move_conflicts(
        &self,
        authorized: &AutoCommit,
        quarantine: &mut CausalQuarantine<'_>,
    ) {
        for (hash, effect) in &self.automation_effects {
            if effect.moved
                && quarantine.is_admitted(hash)
                && projected_item_has_parent_conflict(authorized, &effect.item_id)
            {
                quarantine.exclude(
                    hash,
                    "Automation move conflicts with a concurrent authorized status change".into(),
                );
            }
        }
    }
}

impl AdmissionContent for TincanbanContentPolicy {
    fn check_suffix(
        &mut self,
        raw: &AutoCommit,
        changes: &[Change],
        contains_automation: bool,
    ) -> Result<(), String> {
        if contains_automation {
            require_parent_conflict_free_suffix(raw, changes)?;
        }
        Ok(())
    }

    fn observe_suffix(
        &mut self,
        raw: &Automerge,
        nodes: &[ChangeNode],
        linear: bool,
    ) -> Result<(), String> {
        if !linear
            && nodes
                .iter()
                .any(|node| change_may_rebind_workspace_entities(node.change()))
        {
            return Err(extension_not_applicable(
                "concurrent entity-map replacement can reclassify the admitted prefix",
            ));
        }
        self.extending = true;
        self.touched_application_sources = nodes
            .iter()
            .any(|node| application_source_change_may_touch(raw, node.change()));
        Ok(())
    }

    fn check_signer(
        &mut self,
        mut change: CausalContentChange<'_>,
        record: &IncomingWorkspaceChangeAuthorization,
    ) -> Result<(), String> {
        match change.role {
            WorkspaceRole::Visitor => {
                let views = change.roots().map_err(|reason| {
                    format!("Visitors may change only their own avatar profile ({reason})")
                })?;
                visitor_profile_change_only(&views.0, &views.1, change.person_id).map_err(
                    |reason| {
                        format!("Visitors may change only their own avatar profile ({reason})")
                    },
                )?;
            }
            WorkspaceRole::Automation => {
                let grant = automation_scope(record)?;
                let scope = ReceivedAutomationScope {
                    board: BoardAutomationScope::read(grant)?,
                    expires_at: grant.expires_at,
                    service: grant.service.clone(),
                    membership: grant.membership.clone(),
                };
                if self
                    .automation_scopes
                    .get(change.hash())
                    .is_some_and(|existing| existing != &scope)
                {
                    return Err("Conflicting automation grant scopes".into());
                }
                self.automation_scopes
                    .entry(change.hash().to_owned())
                    .or_insert(scope);
            }
            WorkspaceRole::Owner | WorkspaceRole::Editor => {}
        }
        Ok(())
    }

    fn rejection(&mut self, change: CausalContentChange<'_>) -> Result<Option<String>, String> {
        let scope = self.automation_scopes.remove(change.hash());
        self.content_rejection(change, scope.as_ref().map(|scope| &scope.board))
    }

    fn reconcile_history(
        &mut self,
        raw: Option<&Automerge>,
        quarantine: &mut CausalQuarantine<'_>,
    ) -> Result<(), String> {
        self.quarantine_source_conflicts(raw, quarantine)
    }

    fn needs_projection(&self) -> bool {
        self.automation_effects.values().any(|effect| effect.moved)
    }

    fn reconcile_projection(&self, authorized: &AutoCommit, quarantine: &mut CausalQuarantine<'_>) {
        self.quarantine_move_conflicts(authorized, quarantine);
    }
}

fn automation_scope(
    record: &IncomingWorkspaceChangeAuthorization,
) -> Result<&AutomationGrantScope, String> {
    record
        .grant
        .as_ref()
        .and_then(|grant| grant.payload.automation.as_ref())
        .ok_or_else(|| "Automation grant scope is missing".into())
}

fn require_parent_conflict_free_suffix(raw: &AutoCommit, changes: &[Change]) -> Result<(), String> {
    use automerge::legacy::{Key, ObjectId};
    for change in changes {
        if change.len() > 32_768 {
            return Err(extension_not_applicable(
                "large suffix requires full conflict admission",
            ));
        }
        for operation in change.decode().operations {
            if !matches!(&operation.key, Key::Map(key) if key == "parentId") {
                continue;
            }
            let object = match operation.obj {
                ObjectId::Root => ROOT,
                ObjectId::Id(id) => raw
                    .import_obj(&format!("{}@{}", id.counter(), id.actor()))
                    .map_err(|_| {
                        extension_not_applicable("parent operation target is unavailable")
                    })?,
            };
            if raw
                .get_all(&object, "parentId")
                .is_ok_and(|values| values.len() > 1)
            {
                return Err(extension_not_applicable(
                    "parent conflict can reclassify prior Automation moves",
                ));
            }
        }
    }
    Ok(())
}

fn projected_item_has_parent_conflict(doc: &AutoCommit, item_id: &str) -> bool {
    let mut object = ROOT;
    for key in ["entities", item_id, "placement"] {
        let Ok(Some((
            automerge::Value::Object(automerge::ObjType::Map | automerge::ObjType::Table),
            child,
        ))) = doc.get(&object, key)
        else {
            return false;
        };
        object = child;
    }
    doc.get_all(&object, "parentId")
        .is_ok_and(|values| values.len() > 1)
}

const MAX_APPLICATION_SOURCE_RECORDS: usize = 20_000;
const MAX_APPLICATION_SOURCE_BYTES: usize = 65_536;

/// Admit immutable source observations at the signed change boundary. The
/// materialized root is read at this change's causal frontier, so concurrent
/// independent records remain independent while edits cannot masquerade as
/// creation on a later branch.
fn application_source_change_allowed(
    before: &HydratedValue,
    after: &HydratedValue,
    role: WorkspaceRole,
    workspace_id: &str,
    automation_scope: Option<&BoardAutomationScope>,
) -> Result<Vec<String>, &'static str> {
    let (HydratedValue::Map(before_root), HydratedValue::Map(after_root)) = (before, after) else {
        return Err("Application source workspace root is not a map");
    };
    let empty = automerge::hydrate::Map::default();
    let before_entities = before_root
        .get("entities")
        .and_then(map_value)
        .unwrap_or(&empty);
    let after_entities = after_root
        .get("entities")
        .and_then(map_value)
        .unwrap_or(&empty);

    let candidates = before_entities
        .keys()
        .chain(after_entities.keys())
        .filter(|id| {
            id.starts_with("application-source:")
                || before_entities
                    .get(*id)
                    .and_then(map_value)
                    .and_then(|map| scalar_string(map.get("kind")))
                    .as_deref()
                    == Some("application_source")
                || after_entities
                    .get(*id)
                    .and_then(map_value)
                    .and_then(|map| scalar_string(map.get("kind")))
                    .as_deref()
                    == Some("application_source")
        })
        .cloned()
        .collect::<BTreeSet<_>>();
    if candidates.len() > MAX_APPLICATION_SOURCE_RECORDS {
        return Err("Application source record limit exceeded");
    }

    let mut created_ids = Vec::new();
    for id in candidates {
        let before_value = before_entities.get(&id);
        let after_value = after_entities.get(&id);
        let protected = id.starts_with("application-source:")
            || before_value
                .and_then(map_value)
                .and_then(|map| scalar_string(map.get("kind")))
                .as_deref()
                == Some("application_source")
            || after_value
                .and_then(map_value)
                .and_then(|map| scalar_string(map.get("kind")))
                .as_deref()
                == Some("application_source");
        let before_conflict = map_entry_conflict(before_entities, &id);
        let after_conflict = map_entry_conflict(after_entities, &id);
        if !protected && !before_conflict && !after_conflict {
            continue;
        }
        if before_value == after_value && before_conflict == after_conflict {
            continue;
        }
        if before_value.is_some() {
            return Err("Application source records cannot be edited, deleted, moved, or archived");
        }
        if !matches!(role, WorkspaceRole::Owner | WorkspaceRole::Editor)
            && !(role == WorkspaceRole::Automation
                && automation_scope.is_some_and(|scope| scope.version == 2))
        {
            return Err("This workspace role cannot create application source records");
        }
        let Some(entity) = after_value else {
            continue;
        };
        if after_conflict {
            return Err("Application source record creation has a same-id conflict");
        }
        validate_application_source_entity(&id, entity, after_entities, workspace_id)?;
        created_ids.push(id);
    }
    Ok(created_ids)
}

fn editor_changes_board_settings(raw: &Automerge, change: &Change) -> Result<bool, String> {
    let before = change.deps();
    let after = [change.hash()];
    let keys: BTreeSet<_> = raw
        .keys_at(ROOT, before)
        .chain(raw.keys_at(ROOT, &after))
        .collect();
    let values = |key: &str, heads: &[ChangeHash]| -> Result<_, automerge::AutomergeError> {
        raw.get_all_at(ROOT, key, heads)?
            .into_iter()
            .map(|(value, id)| {
                let value = match value {
                    automerge::Value::Object(_) => ReadDoc::hydrate(raw, &id, Some(heads))?,
                    automerge::Value::Scalar(scalar) => HydratedValue::Scalar(scalar.into_owned()),
                };
                Ok((id, value))
            })
            .collect::<Result<Vec<_>, _>>()
    };
    for key in keys
        .iter()
        .filter(|key| !matches!(key.as_str(), "entities" | "title"))
    {
        if values(key, before).map_err(|error| error.to_string())?
            != values(key, &after).map_err(|error| error.to_string())?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn touched_entity_ids(raw: &Automerge, change: &Change) -> Option<BTreeSet<String>> {
    use automerge::legacy::{Key, ObjectId};

    if change.len() > 32_768 || raw.get_change_meta_by_hash(&change.hash()).is_none() {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut paths = HashMap::new();
    for operation in change.decode().operations {
        let ObjectId::Id(object) = &operation.obj else {
            if matches!(&operation.key, Key::Map(key) if key == "entities") {
                return None;
            }
            continue;
        };
        if !paths.contains_key(object) {
            let id = raw
                .import_obj(&format!("{}@{}", object.counter(), object.actor()))
                .ok()?;
            // Only immutable parent map keys identify an entity. Visibility and
            // list positions can change, so read values at causal heads below.
            paths.insert(object.clone(), raw.parents(&id).ok()?.path());
        }
        match paths.get(object)?.as_slice() {
            [(_, Prop::Map(root)), (_, Prop::Map(id)), ..] if root == "entities" => {
                ids.insert(id.clone());
            }
            [(_, Prop::Map(root))] if root == "entities" => {
                let Key::Map(id) = operation.key else {
                    return None;
                };
                ids.insert(id.to_string());
            }
            [] => return None,
            _ => {}
        }
    }
    Some(ids)
}

fn entity_change_rejection(
    raw: &Automerge,
    change: &Change,
    touched: Option<&BTreeSet<String>>,
    role: WorkspaceRole,
    person_id: &str,
) -> Result<Option<&'static str>, String> {
    type Entity = Option<HydratedValue>;
    let previous = change.deps();
    let next = [change.hash()];
    let before = workspace_entity_map_at(raw, previous);
    let after = workspace_entity_map_at(raw, &next);
    if after.is_none() && (before.is_some() || role == WorkspaceRole::Editor) {
        return Ok(Some("Invalid workspace entities after change"));
    }
    let value = |map: Option<&ObjId>,
                 id: &str,
                 heads: &[ChangeHash]|
     -> Result<Entity, automerge::AutomergeError> {
        let Some(map) = map else { return Ok(None) };
        match raw.get_at(map, id, heads)? {
            Some((automerge::Value::Object(_), object)) => {
                ReadDoc::hydrate(raw, &object, Some(heads)).map(Some)
            }
            Some((automerge::Value::Scalar(scalar), _)) => {
                Ok(Some(HydratedValue::Scalar(scalar.into_owned())))
            }
            None => Ok(None),
        }
    };
    let all_ids;
    let ids = match touched {
        Some(ids) => ids,
        None => {
            all_ids = before
                .iter()
                .flat_map(|map| raw.keys_at(map, previous))
                .chain(after.iter().flat_map(|map| raw.keys_at(map, &next)))
                .collect();
            &all_ids
        }
    };
    let declared_kind = |entity: &Entity| scalar_string(map_value(entity.as_ref()?)?.get("kind"));
    let entity_kind = |entity: &Entity| -> Option<String> {
        let entity = map_value(entity.as_ref()?)?;
        if is_item_map(entity)
            && scalar_string(entity.get("id")).is_some()
            && scalar_string(entity.get("title")).is_some()
            && entity.get("placement").and_then(map_value).is_some()
        {
            return Some("item".into());
        }
        scalar_string(entity.get("kind"))
    };
    for id in ids {
        let old = value(before.as_ref(), id, previous).map_err(|error| error.to_string())?;
        let new = value(after.as_ref(), id, &next).map_err(|error| error.to_string())?;
        if old == new {
            continue;
        }
        let old_declared = declared_kind(&old);
        let new_declared = declared_kind(&new);
        let kinds = [old_declared.as_deref(), new_declared.as_deref()];
        let old_kind = entity_kind(&old);
        let new_kind = entity_kind(&new);
        if id.starts_with("application-source:") || kinds.contains(&Some("application_source")) {
            continue;
        }
        if id.starts_with("member-profile:") || kinds.contains(&Some("member_profile")) {
            if *id != format!("member-profile:{person_id}")
                || profile_delta_rejection(old.as_ref(), new.as_ref(), person_id).is_some()
            {
                return Ok(Some("A participant may change only their own profile"));
            }
            continue;
        }
        let content = !id.starts_with("automation:")
            && !kinds.contains(&Some("automation"))
            && matches!(new_kind.as_deref(), Some("item" | "document" | "artifact"))
            && (old.is_none() || old_kind == new_kind);
        if role == WorkspaceRole::Editor && !content {
            return Ok(Some("Only the owner can edit board structure"));
        }
        if content && new_kind.as_deref() == Some("item") {
            let Some(parent) = new.as_ref().and_then(map_value).and_then(placement_parent) else {
                return Ok(Some("Invalid item parent"));
            };
            let parent =
                value(after.as_ref(), &parent, &next).map_err(|error| error.to_string())?;
            if !matches!(entity_kind(&parent).as_deref(), Some("column" | "item")) {
                return Ok(Some("Invalid item parent"));
            }
        }
    }
    Ok(None)
}

fn workspace_entity_map_at(raw: &Automerge, heads: &[ChangeHash]) -> Option<ObjId> {
    let (value, id) = raw.get_at(ROOT, "entities", heads).ok()??;
    matches!(value, automerge::Value::Object(automerge::ObjType::Map)).then_some(id)
}

fn application_source_change_may_touch(raw: &Automerge, change: &Change) -> bool {
    let ids = touched_entity_ids(raw, change);
    may_change_application_sources(raw, change, ids.as_ref())
}

fn may_change_application_sources(
    raw: &Automerge,
    change: &Change,
    ids: Option<&BTreeSet<String>>,
) -> bool {
    let Some(ids) = ids else { return true };
    if ids.is_empty() { return false; }
    if ids.iter().any(|id| id.starts_with("application-source:")) {
        return true;
    }
    let next = [change.hash()];
    [change.deps(), &next].into_iter().any(|heads| {
        let Some(entities) = workspace_entity_map_at(raw, heads) else {
            return false;
        };
        ids.iter().any(|id| match raw.get_at(&entities, id, heads) {
            Ok(Some((automerge::Value::Object(_), object))) => {
                application_source_kind_at(raw, &object, heads)
            }
            Ok(_) => false,
            Err(_) => true,
        })
    })
}

fn application_source_kind_at(
    raw: &Automerge,
    object: &ObjId,
    heads: &[automerge::ChangeHash],
) -> bool {
    match raw.get_at(object, "kind", heads) {
        Ok(Some((automerge::Value::Scalar(value), _))) => {
            matches!(value.as_ref(), ScalarValue::Str(text) if text == "application_source")
        }
        Ok(Some((automerge::Value::Object(automerge::ObjType::Text), id))) => {
            raw.length_at(&id, heads) == 18
                && raw
                    .text_at(&id, heads)
                    .is_ok_and(|text| text == "application_source")
        }
        _ => false,
    }
}

fn map_entry_conflict(map: &automerge::hydrate::Map, id: &str) -> bool {
    map.deref().get(id).is_some_and(|value| value.conflict)
}

fn application_source_conflicts(raw: &Automerge) -> BTreeSet<String> {
    let Ok(HydratedValue::Map(root)) = ReadDoc::hydrate(raw, &ROOT, None) else {
        return BTreeSet::new();
    };
    let Some(HydratedValue::Map(entities)) = root.get("entities") else {
        return BTreeSet::new();
    };
    entities
        .iter()
        .filter_map(|(id, value)| {
            let source_candidate = id.starts_with("application-source:")
                || map_value(&value.value)
                    .and_then(|map| scalar_string(map.get("kind")))
                    .as_deref()
                    == Some("application_source");
            (source_candidate && (value.conflict || hydrated_map_has_conflict(&value.value)))
                .then(|| id.clone())
        })
        .collect()
}

fn workspace_entities_map_rebound(raw: &Automerge, change: &Change) -> Option<ObjId> {
    if !change_may_rebind_workspace_entities(change) {
        return None;
    }
    let Ok(Some((before_value, before_id))) = raw.get_at(ROOT, "entities", change.deps()) else {
        return None;
    };
    if !matches!(
        before_value,
        automerge::Value::Object(automerge::ObjType::Map)
    ) {
        return None;
    }
    let hash = change.hash();
    match raw.get_at(ROOT, "entities", &[hash]) {
        Ok(Some((automerge::Value::Object(automerge::ObjType::Map), after_id)))
            if before_id == after_id =>
        {
            None
        }
        Ok(_) => Some(before_id),
        Err(_) => None,
    }
}

fn change_may_rebind_workspace_entities(change: &Change) -> bool {
    use automerge::legacy::{Key, ObjectId};

    // Small changes can prove that the root binding was untouched from their
    // operation targets. Large changes retain the conservative frontier check.
    if change.len() > 32_768 {
        return true;
    }
    change.decode().operations.iter().any(|operation| {
        matches!(operation.obj, ObjectId::Root)
            && matches!(&operation.key, Key::Map(key) if key == "entities")
    })
}

fn workspace_entities_object_at_frontier(raw: &Automerge, head: ChangeHash) -> Option<ObjId> {
    let (value, id) = raw.get_at(ROOT, "entities", &[head]).ok()??;
    matches!(value, automerge::Value::Object(automerge::ObjType::Map)).then_some(id)
}

fn hydrated_map_has_conflict(value: &HydratedValue) -> bool {
    match value {
        HydratedValue::Map(map) => map
            .iter()
            .any(|(_, entry)| entry.conflict || hydrated_map_has_conflict(&entry.value)),
        _ => false,
    }
}

fn validate_application_source_entity(
    entity_id: &str,
    value: &HydratedValue,
    entities: &automerge::hydrate::Map,
    workspace_id: &str,
) -> Result<(), &'static str> {
    let Some(entity) = map_value(value) else {
        return Err("Application source entity is malformed");
    };
    let Some(record_id) = entity_id.strip_prefix("application-source:") else {
        return Err("Application source id must use its reserved prefix");
    };
    if record_id.is_empty()
        || record_id.len() > 128
        || !record_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("Application source id is malformed");
    }
    if entity.len() != 8
        || scalar_string(entity.get("id")).as_deref() != Some(entity_id)
        || scalar_string(entity.get("kind")).as_deref() != Some("application_source")
        || scalar_string(entity.get("title")).as_deref() != Some("Application source")
        || !matches!(
            entity.get("archivedAt"),
            Some(HydratedValue::Scalar(ScalarValue::Null))
        )
    {
        return Err("Application source entity fields are malformed");
    }
    let created_at = scalar_string(entity.get("createdAt"))
        .ok_or("Application source creation time is missing")?;
    let updated_at = scalar_string(entity.get("updatedAt"))
        .ok_or("Application source update time is missing")?;
    if created_at != updated_at || !canonical_rfc3339(&created_at) {
        return Err("Application source timestamps must be equal canonical ISO values");
    }
    let placement = entity
        .get("placement")
        .and_then(map_value)
        .ok_or("Application source placement is missing")?;
    if placement.len() != 2 || scalar_string(placement.get("rank")).as_deref() != Some("0/1") {
        return Err("Application source placement is malformed");
    }
    let card_id = scalar_string(placement.get("parentId"))
        .ok_or("Application source parent card is missing")?;
    if !valid_js_identifier(&card_id) {
        return Err("Application source parent card id is outside bounds");
    }
    let Some(card) = entities.get(&card_id).and_then(map_value) else {
        return Err("Application source parent card does not exist");
    };
    if scalar_string(card.get("id")).as_deref() != Some(card_id.as_str())
        || card.get("kind").is_some()
        || !is_item_map(card)
    {
        return Err("Application source parent must be a kindless item card");
    }
    let data = scalar_string(entity.get("data")).ok_or("Application source data is missing")?;
    if data.len() > MAX_APPLICATION_SOURCE_BYTES {
        return Err("Application source data exceeds size limit");
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&data).map_err(|_| "Application source data is not valid JSON")?;
    if meta_mesh_core::canonicalize_json(&parsed).as_deref() != Ok(data.as_str()) {
        return Err("Application source data must use canonical JSON encoding");
    }
    let object = parsed
        .as_object()
        .ok_or("Application source data must be a JSON object")?;
    const REQUIRED_SOURCE_FIELDS: &[&str] = &[
        "kind",
        "version",
        "recordId",
        "workspaceId",
        "cardId",
        "applicationId",
        "observation",
    ];
    const ALLOWED_SOURCE_FIELDS: &[&str] = &[
        "kind",
        "version",
        "recordId",
        "workspaceId",
        "cardId",
        "applicationId",
        "messageIds",
        "atsId",
        "observation",
    ];
    let version = object.get("version").and_then(serde_json::Value::as_u64);
    let refs_valid = match version {
        Some(1) => !object.contains_key("messageIds") && !object.contains_key("atsId"),
        Some(2) => {
            let message_ids_valid = object.get("messageIds").is_none_or(|value| {
                value.as_array().is_some_and(|ids| {
                    !ids.is_empty()
                        && ids.len() <= 40
                        && ids.iter().all(|id| {
                            id.as_str().is_some_and(|text| {
                                !text.trim().is_empty() && js_units(text) <= 500
                            })
                        })
                })
            });
            let ats_id_valid = object.get("atsId").is_none_or(|value| {
                value
                    .as_str()
                    .is_some_and(|text| !text.trim().is_empty() && js_units(text) <= 256)
            });
            let has_reference = object
                .get("messageIds")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|ids| !ids.is_empty())
                || object
                    .get("atsId")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|text| !text.trim().is_empty());
            message_ids_valid && ats_id_valid && has_reference
        }
        _ => false,
    };
    if REQUIRED_SOURCE_FIELDS
        .iter()
        .any(|key| !object.contains_key(*key))
        || object
            .keys()
            .any(|key| !ALLOWED_SOURCE_FIELDS.contains(&key.as_str()))
        || !refs_valid
        || object.get("kind").and_then(serde_json::Value::as_str)
            != Some("application-source-observation")
        || object.get("recordId").and_then(serde_json::Value::as_str) != Some(record_id)
        || object
            .get("workspaceId")
            .and_then(serde_json::Value::as_str)
            != Some(workspace_id)
        || object.get("cardId").and_then(serde_json::Value::as_str) != Some(card_id.as_str())
        || !valid_js_identifier(workspace_id)
        || !valid_js_identifier(card_id.as_str())
        || !object
            .get("applicationId")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|application_id| js_units(application_id) <= 513)
        || object
            .get("applicationId")
            .and_then(serde_json::Value::as_str)
            != Some(format!("{workspace_id}:{card_id}").as_str())
    {
        return Err("Application source data scope or schema is invalid");
    }
    validate_application_source_observation(
        object
            .get("observation")
            .and_then(serde_json::Value::as_object)
            .ok_or("Application source observation is missing")?,
        record_id,
        workspace_id,
        &card_id,
        &format!("{workspace_id}:{card_id}"),
        entities,
    )
}

fn validate_application_source_observation(
    observation: &serde_json::Map<String, serde_json::Value>,
    record_id: &str,
    workspace_id: &str,
    card_id: &str,
    application_id: &str,
    entities: &automerge::hydrate::Map,
) -> Result<(), &'static str> {
    const FIELDS: &[&str] = &[
        "phase",
        "origin",
        "status",
        "observedAt",
        "jobUrl",
        "originalRecordId",
        "company",
        "title",
        "text",
        "extractorVersion",
        "contentDigest",
        "reason",
    ];
    if observation
        .keys()
        .any(|key| !FIELDS.contains(&key.as_str()))
    {
        return Err("Application source observation has unknown fields");
    }
    let phase = json_string(observation, "phase")?;
    let origin = json_string(observation, "origin")?;
    let status = json_string(observation, "status")?;
    if !matches!(phase, "original" | "refresh" | "legacy")
        || !matches!(origin, "website" | "email" | "manual" | "legacy")
        || !matches!(
            status,
            "available" | "pending" | "not-found" | "unavailable" | "missing-evidence"
        )
    {
        return Err("Application source observation enum is invalid");
    }
    let observed_at = json_string(observation, "observedAt")?;
    if !canonical_rfc3339(observed_at) {
        return Err("Application source observation time is not canonical ISO");
    }
    if let Some(url) = observation.get("jobUrl") {
        let raw = url.as_str().ok_or("Application source URL must be text")?;
        let parsed = url::Url::parse(raw).map_err(|_| "Application source URL is invalid")?;
        if parsed.scheme() != "https"
            || parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || js_units(raw) > 4096
        {
            return Err("Application source URL must use HTTPS without credentials");
        }
    }
    let available_fields = [
        "company",
        "title",
        "text",
        "extractorVersion",
        "contentDigest",
    ];
    if status == "available" {
        if observation.contains_key("reason") {
            return Err("Available application source cannot contain a reason");
        }
        let company = json_string(observation, "company")?;
        let title = json_string(observation, "title")?;
        let text = json_string(observation, "text")?;
        let extractor = json_string(observation, "extractorVersion")?;
        let digest = json_string(observation, "contentDigest")?;
        if company.trim().is_empty()
            || js_units(company) > 512
            || title.trim().is_empty()
            || js_units(title) > 2048
            || text.trim().is_empty()
            || js_units(text) > 48_000
            || extractor.trim().is_empty()
            || js_units(extractor) > 128
        {
            return Err("Available application source content is outside bounds");
        }
        let decoded = URL_SAFE_NO_PAD
            .decode(digest)
            .map_err(|_| "Application source digest is malformed")?;
        if decoded.len() != 32 || URL_SAFE_NO_PAD.encode(Sha256::digest(text.as_bytes())) != digest
        {
            return Err("Application source digest does not match its text");
        }
    } else if available_fields
        .iter()
        .any(|field| observation.contains_key(*field))
    {
        return Err("Non-available application source cannot contain extracted content");
    }
    if let Some(reason) = observation.get("reason") {
        let reason = reason
            .as_str()
            .ok_or("Application source reason must be text")?;
        if js_units(reason) > 2048 {
            return Err("Application source reason exceeds size limit");
        }
    }
    match phase {
        "refresh" => {
            let original_id = json_string(observation, "originalRecordId")?;
            if original_id == record_id || !valid_source_record_id(original_id) {
                return Err("Application refresh source reference is invalid");
            }
            let key = format!("application-source:{original_id}");
            let Some(original) = entities.get(&key).and_then(map_value) else {
                return Err("Application refresh source record is missing");
            };
            let source_data = scalar_string(original.get("data"))
                .ok_or("Application refresh source record is malformed")?;
            let source: serde_json::Value = serde_json::from_str(&source_data)
                .map_err(|_| "Application refresh source record is malformed")?;
            if source
                .get("applicationId")
                .and_then(serde_json::Value::as_str)
                != Some(application_id)
                || source
                    .get("workspaceId")
                    .and_then(serde_json::Value::as_str)
                    != Some(workspace_id)
                || source.get("cardId").and_then(serde_json::Value::as_str) != Some(card_id)
                || source.get("recordId").and_then(serde_json::Value::as_str) != Some(original_id)
                || source
                    .pointer("/observation/phase")
                    .and_then(serde_json::Value::as_str)
                    != Some("original")
            {
                return Err(
                    "Application refresh reference must name an original from the same application",
                );
            }
            // Check the target phase before full validation: validating another refresh
            // recursively follows its reference and would permit a cyclic chain to exhaust
            // the stack on hostile input.
            validate_application_source_entity(
                &key,
                &HydratedValue::Map(original.clone()),
                entities,
                workspace_id,
            )?;
        }
        "original" | "legacy" if observation.contains_key("originalRecordId") => {
            return Err("Only refresh observations can reference an original record");
        }
        _ => {}
    }
    if phase == "legacy" {
        if origin != "legacy" || status != "missing-evidence" {
            return Err("Legacy application source must be marked missing-evidence");
        }
    } else if origin == "legacy" || status == "missing-evidence" {
        return Err("Non-legacy application source cannot use legacy markers");
    }
    Ok(())
}

fn valid_source_record_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn js_units(value: &str) -> usize {
    value.encode_utf16().count()
}

fn valid_js_identifier(value: &str) -> bool {
    !value.is_empty() && js_units(value) <= 256
}

fn json_string<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> Result<&'a str, &'static str> {
    object
        .get(key)
        .and_then(serde_json::Value::as_str)
        .ok_or("Application source observation field is missing or malformed")
}

fn canonical_rfc3339(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 24
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || bytes[23] != b'Z'
    {
        return false;
    }
    let Ok(parsed) =
        time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
    else {
        return false;
    };
    parsed.offset() == time::UtcOffset::UTC && parsed.nanosecond() % 1_000_000 == 0
}

fn visitor_profile_change_only(
    before: &HydratedValue,
    after: &HydratedValue,
    person_id: &str,
) -> Result<(), &'static str> {
    let (Some(before_root), Some(after_root)) = (map_value(before), map_value(after)) else {
        return Err("root is not a map");
    };
    let (Some(before_entities), Some(after_entities)) = (
        before_root.get("entities").and_then(map_value),
        after_root.get("entities").and_then(map_value),
    ) else {
        return Err("entity map is missing");
    };
    if !maps_match_except(before_root, after_root, "entities") {
        return Err("workspace root changed");
    }
    let profile_id = format!("member-profile:{person_id}");
    if !maps_match_except(before_entities, after_entities, &profile_id) {
        return Err("another entity changed");
    }
    if let Some(reason) = profile_delta_rejection(
        before_entities.get(&profile_id),
        after_entities.get(&profile_id),
        person_id,
    ) {
        return Err(reason);
    }
    Ok(())
}

/// Validate one board-only before/after projection using the same immutable
/// Automation transition policy as causal admission. The JSON roots must have
/// an `entities` map keyed by entity ID; no workspace history or keys are used.
fn validate_automation_board_transition(
    before: &serde_json::Value,
    after: &serde_json::Value,
    scope: &BoardAutomationScope,
) -> Result<(), String> {
    let before = hydrated_json_value(before).map_err(str::to_string)?;
    let after = hydrated_json_value(after).map_err(str::to_string)?;
    automation_transition_allowed(&before, &after, scope)
        .map(|_| ())
        .map_err(str::to_string)
}

/// Validate several independently coalesced card effects by decomposing them
/// into one-card steps and applying the causal admission validator to each.
/// Board settings, schema entities and other entity classes cannot be changed.
pub(crate) fn validate_automation_board_transitions(
    before: &serde_json::Value,
    after: &serde_json::Value,
    scope: &BoardAutomationScope,
) -> Result<(), String> {
    let (before_root, before_entities) = board_projection_parts(before)?;
    let (after_root, after_entities) = board_projection_parts(after)?;
    let mut before_root_only = before_root.clone();
    let mut after_root_only = after_root.clone();
    before_root_only.remove("entities");
    after_root_only.remove("entities");
    if before_root_only != after_root_only {
        return Err("Automation cannot change workspace settings or schema".into());
    }

    let changed_ids = before_entities
        .keys()
        .chain(after_entities.keys())
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    let mut card_ids = std::collections::BTreeSet::new();
    let mut source_ids = std::collections::BTreeSet::new();
    let mut rank_ids = std::collections::BTreeSet::new();
    for id in changed_ids {
        let left = before_entities.get(&id);
        let right = after_entities.get(&id);
        if left == right {
            continue;
        }
        if id.starts_with("application-source:") {
            source_ids.insert(id);
        } else if left.is_some_and(json_item_map) || right.is_some_and(json_item_map) {
            if left
                .zip(right)
                .is_some_and(|(left, right)| json_rank_only_item(left, right))
            {
                rank_ids.insert(id);
            } else {
                card_ids.insert(id);
            }
        } else {
            return Err(
                "Automation cannot change board structure, fields, or other entity types".into(),
            );
        }
    }

    for source_id in &source_ids {
        let card_id = after_entities
            .get(source_id)
            .and_then(json_placement_parent)
            .or_else(|| {
                before_entities
                    .get(source_id)
                    .and_then(json_placement_parent)
            })
            .ok_or("Automation source card is missing")?;
        card_ids.insert(card_id);
    }
    if card_ids.is_empty() {
        return Err("Automation change must affect one job card".into());
    }

    let mut current = before.clone();
    let mut assigned_ranks = std::collections::BTreeSet::new();
    for card_id in card_ids {
        let current_entities = current
            .get("entities")
            .and_then(serde_json::Value::as_object)
            .ok_or("Automation entity map is missing")?;
        let mut next = current.clone();
        let next_entities = next
            .get_mut("entities")
            .and_then(serde_json::Value::as_object_mut)
            .ok_or("Automation entity map is missing")?;
        match after_entities.get(&card_id) {
            Some(value) => {
                next_entities.insert(card_id.clone(), value.clone());
            }
            None => {
                next_entities.remove(&card_id);
            }
        }
        for source_id in &source_ids {
            let source_card_id = after_entities
                .get(source_id)
                .and_then(json_placement_parent)
                .or_else(|| {
                    before_entities
                        .get(source_id)
                        .and_then(json_placement_parent)
                });
            if source_card_id.as_deref() == Some(card_id.as_str()) {
                match after_entities.get(source_id) {
                    Some(value) => {
                        next_entities.insert(source_id.clone(), value.clone());
                    }
                    None => {
                        next_entities.remove(source_id);
                    }
                }
            }
        }

        let old_parent = current_entities
            .get(&card_id)
            .and_then(json_placement_parent);
        let new_parent = after_entities.get(&card_id).and_then(json_placement_parent);
        for rank_id in &rank_ids {
            if assigned_ranks.contains(rank_id) {
                continue;
            }
            let left_parent = current_entities
                .get(rank_id)
                .and_then(json_placement_parent);
            let right_parent = after_entities.get(rank_id).and_then(json_placement_parent);
            let relevant = [old_parent.as_deref(), new_parent.as_deref()]
                .into_iter()
                .flatten()
                .any(|parent| {
                    left_parent.as_deref() == Some(parent)
                        || right_parent.as_deref() == Some(parent)
                });
            if relevant {
                match after_entities.get(rank_id) {
                    Some(value) => {
                        next_entities.insert(rank_id.clone(), value.clone());
                    }
                    None => {
                        next_entities.remove(rank_id);
                    }
                }
                assigned_ranks.insert(rank_id.clone());
            }
        }
        validate_automation_board_transition(&current, &next, scope)?;
        current = next;
    }
    if current != *after {
        return Err(
            "Automation transition cannot be safely decomposed into approved card effects".into(),
        );
    }
    Ok(())
}

fn board_projection_parts(
    value: &serde_json::Value,
) -> Result<
    (
        &serde_json::Map<String, serde_json::Value>,
        &serde_json::Map<String, serde_json::Value>,
    ),
    String,
> {
    let root = value
        .as_object()
        .ok_or("Automation board projection root is invalid")?;
    let entities = root
        .get("entities")
        .and_then(serde_json::Value::as_object)
        .ok_or("Automation entity map is missing")?;
    Ok((root, entities))
}

fn json_item_map(value: &serde_json::Value) -> bool {
    value.get("body").is_some_and(serde_json::Value::is_string)
        && value
            .get("values")
            .is_some_and(serde_json::Value::is_object)
}

fn json_placement_parent(value: &serde_json::Value) -> Option<String> {
    value
        .get("placement")?
        .get("parentId")?
        .as_str()
        .map(str::to_string)
}

fn json_rank_only_item(before: &serde_json::Value, after: &serde_json::Value) -> bool {
    if !json_item_map(before)
        || !json_item_map(after)
        || json_placement_parent(before) != json_placement_parent(after)
    {
        return false;
    }
    let (Some(before_placement), Some(after_placement)) = (
        before
            .get("placement")
            .and_then(serde_json::Value::as_object),
        after
            .get("placement")
            .and_then(serde_json::Value::as_object),
    ) else {
        return false;
    };
    let mut left = before.clone();
    let mut right = after.clone();
    let (Some(left_map), Some(right_map)) = (left.as_object_mut(), right.as_object_mut()) else {
        return false;
    };
    left_map.remove("placement");
    right_map.remove("placement");
    let mut left_placement = before_placement.clone();
    let mut right_placement = after_placement.clone();
    let left_rank = left_placement.remove("rank");
    let right_rank = right_placement.remove("rank");
    left == right && left_placement == right_placement && left_rank != right_rank
}

fn hydrated_json_value(value: &serde_json::Value) -> Result<HydratedValue, &'static str> {
    use automerge::hydrate::{List, Map};

    match value {
        serde_json::Value::Null => Ok(HydratedValue::Scalar(ScalarValue::Null)),
        serde_json::Value::Bool(value) => Ok(HydratedValue::Scalar(ScalarValue::Boolean(*value))),
        serde_json::Value::Number(value) => {
            if let Some(value) = value.as_i64() {
                Ok(HydratedValue::Scalar(ScalarValue::Int(value)))
            } else if let Some(value) = value.as_u64() {
                Ok(HydratedValue::Scalar(ScalarValue::Uint(value)))
            } else if let Some(value) = value.as_f64() {
                Ok(HydratedValue::Scalar(ScalarValue::F64(value)))
            } else {
                Err("Automation board projection contains an unsupported number")
            }
        }
        serde_json::Value::String(value) => Ok(HydratedValue::Scalar(ScalarValue::Str(
            value.clone().into(),
        ))),
        serde_json::Value::Array(values) => Ok(HydratedValue::List(List::from(
            values
                .iter()
                .map(hydrated_json_value)
                .collect::<Result<Vec<_>, _>>()?,
        ))),
        serde_json::Value::Object(values) => Ok(HydratedValue::Map(Map::from(
            values
                .iter()
                .map(|(key, value)| Ok((key.clone(), hydrated_json_value(value)?)))
                .collect::<Result<std::collections::HashMap<_, _>, &'static str>>()?,
        ))),
    }
}

fn automation_transition_allowed(
    before_value: &HydratedValue,
    after_value: &HydratedValue,
    scope: &BoardAutomationScope,
) -> Result<AutomationEffect, &'static str> {
    let (Some(left_root), Some(right_root)) = (map_value(before_value), map_value(after_value))
    else {
        return Err("Automation workspace root is invalid");
    };
    let (Some(left_entities), Some(right_entities)) = (
        left_root.get("entities").and_then(map_value),
        right_root.get("entities").and_then(map_value),
    ) else {
        return Err("Automation entity map is missing");
    };
    if !maps_match_except(left_root, right_root, "entities") {
        return Err("Automation cannot change workspace settings or schema");
    }
    let board = right_entities
        .get(&scope.board_id)
        .ok_or("Automation board is missing")?;
    let board_map = map_value(board).ok_or("Automation board is invalid")?;
    if scalar_string(board_map.get("kind")).as_deref() != Some("board")
        || is_archived(board_map.get("archivedAt"))
    {
        return Err("Automation board is invalid");
    }
    let archive_id = scalar_string(board_map.get("archiveColumnId"));
    let (destination, jobs) = match &scope.columns {
        AutomationColumns::Jobs(columns) => (columns.lead.as_str(), Some(columns)),
        AutomationColumns::PrivateTask { inbox } => {
            if board_map.contains_key("publicationOrigin") {
                return Err("Private tasks require a private board");
            }
            (inbox.as_str(), None)
        }
    };
    let applied = jobs.and_then(|columns| columns.applied.as_deref());
    let mut approved_columns = vec![destination];
    if let Some(columns) = jobs {
        approved_columns.extend([columns.interview.as_str(), columns.rejected.as_str()]);
        approved_columns.extend(applied);
    }
    let mut board_columns = std::collections::HashSet::new();
    for (id, entity) in right_entities.iter() {
        let Some(map) = map_value(&entity.value) else {
            continue;
        };
        if scalar_string(map.get("kind")).as_deref() != Some("column") {
            continue;
        }
        let Some(placement) = map.get("placement").and_then(map_value) else {
            continue;
        };
        if scalar_string(placement.get("parentId")).as_deref() == Some(scope.board_id.as_str())
            && archive_id.as_deref() != Some(id.as_str())
            && !is_archived(map.get("archivedAt"))
        {
            board_columns.insert(id.clone());
        }
    }
    for id in approved_columns {
        let Some(column) = right_entities.get(id) else {
            return Err("Automation column binding is missing");
        };
        let Some(map) = map_value(column) else {
            return Err("Automation column binding is invalid");
        };
        let Some(placement) = map.get("placement").and_then(map_value) else {
            return Err("Automation column placement is invalid");
        };
        if !board_columns.contains(id)
            || (jobs.is_none() && map.contains_key("archive"))
            || archive_id.as_deref() == Some(id)
            || is_archived(map.get("archivedAt"))
            || scalar_string(map.get("kind")).as_deref() != Some("column")
            || scalar_string(placement.get("parentId")).as_deref() != Some(scope.board_id.as_str())
        {
            return Err("Automation column is outside the approved board");
        }
    }
    for field_id in &scope.field_ids {
        let Some(field) = right_entities.get(field_id) else {
            return Err("Automation field binding is missing");
        };
        let Some(field_map) = map_value(field) else {
            return Err("Automation field binding is invalid");
        };
        let Some(placement) = field_map.get("placement").and_then(map_value) else {
            return Err("Automation field placement is invalid");
        };
        if scalar_string(field_map.get("kind")).as_deref() != Some("field")
            || scalar_string(placement.get("parentId")).as_deref() != Some(scope.board_id.as_str())
        {
            return Err("Automation field is outside the approved board");
        }
    }
    let ids = left_entities
        .keys()
        .chain(right_entities.keys())
        .cloned()
        .collect::<std::collections::BTreeSet<_>>();
    let mut changed_items = Vec::new();
    let mut rank_siblings = Vec::new();
    let mut source_append = None;
    for id in ids {
        let left = left_entities.get(&id);
        let right = right_entities.get(&id);
        if left == right {
            continue;
        }
        if jobs.is_none() && left.is_some() {
            return Err("Private tasks cannot change existing entities");
        }
        if id.starts_with("application-source:") {
            if scope.version != 2 || left.is_some() || source_append.is_some() {
                return Err("Automation source append requires v2 and one new immutable record");
            }
            source_append = Some(right.ok_or("Automation cannot delete application sources")?);
            continue;
        }
        if let (Some(left), Some(right)) = (left, right) {
            if rank_only_item(left, right) {
                rank_siblings.push((left, right));
                continue;
            }
        }
        changed_items.push((id, left, right));
    }
    // A source-only refresh still has exactly one bound card. This does not
    // permit an original to be retroactively invented for an existing card.
    if changed_items.is_empty() {
        if let Some(source) = source_append {
            let card_id = map_value(source)
                .and_then(placement_parent)
                .ok_or("Automation source card is missing")?;
            changed_items.push((
                card_id.clone(),
                left_entities.get(&card_id),
                right_entities.get(&card_id),
            ));
        }
    }
    if changed_items.len() != 1 {
        return Err("Automation change must affect one job card");
    }
    let (item_id, before_item, after_item) = changed_items.pop().unwrap();
    let after_item = after_item.ok_or("Automation cannot delete job cards")?;
    let after_map = map_value(after_item).ok_or("Automation item is invalid")?;
    if !is_item_map(after_map) || entity_has_child(right_entities, &item_id) {
        return Err("Automation can change only leaf job cards");
    }
    if scalar_string(after_map.get("id")).as_deref() != Some(item_id.as_str()) {
        return Err("Automation item ID does not match its entity key");
    }
    if let Some(source) = source_append {
        check_automation_source_append(source, &item_id, before_item.is_some(), left_entities)?;
    }
    let after_parent = placement_parent(after_map).ok_or("Automation item placement is invalid")?;
    let source_parent;
    if let Some(before_item) = before_item {
        let columns = jobs.ok_or("Private tasks cannot change existing cards")?;
        let before_map = map_value(before_item).ok_or("Automation item base is invalid")?;
        let old_parent =
            placement_parent(before_map).ok_or("Automation item base placement is invalid")?;
        if !is_item_map(before_map)
            || entity_has_child(left_entities, &item_id)
            || is_archived(before_map.get("archivedAt"))
            || is_archived(after_map.get("archivedAt"))
            || archive_id.as_deref() == Some(old_parent.as_str())
            || !board_columns.contains(&old_parent)
        {
            return Err("Automation can change only active leaf cards on the approved board");
        }
        if old_parent != after_parent
            && after_parent != columns.interview
            && after_parent != columns.rejected
            && applied != Some(after_parent.as_str())
        {
            return Err("Automation can move cards only to approved application columns");
        }
        check_item_delta(before_map, after_map, &scope.field_ids)?;
        if old_parent == after_parent
            && before_map.get("values") == after_map.get("values")
            && source_append.is_none()
        {
            return Err("Automation change has no approved card effect");
        }
        if before_map.get("workflow") != after_map.get("workflow") {
            if old_parent == after_parent {
                return Err("Automation cannot change workflow without moving the card");
            }
            if let Some(workflow) = after_map.get("workflow") {
                let (column_id, changed_at) =
                    automation_workflow_fields(workflow).ok_or("Automation workflow is invalid")?;
                if column_id != after_parent || changed_at.is_empty() {
                    return Err("Automation workflow does not match card placement");
                }
            }
        }
        source_parent = old_parent;
    } else {
        if jobs.is_none() {
            check_private_task(after_map, &item_id, &after_parent, destination)?;
        } else if after_parent != destination && applied != Some(after_parent.as_str()) {
            return Err(
                "Automation can create cards only in Lead or an explicitly approved Applied column",
            );
        }
        if is_archived(after_map.get("archivedAt")) {
            return Err("Automation can create only active cards");
        }
        let permitted_keys = [
            "id",
            "title",
            "body",
            "values",
            "placement",
            "archivedAt",
            "createdAt",
            "updatedAt",
            "lastActivityAt",
            "workflow",
            "lifecycle",
        ];
        if after_map
            .keys()
            .any(|key| !permitted_keys.contains(&key.as_str()))
        {
            return Err("Automation item contains unexpected properties");
        }
        let values = map_value(
            after_map
                .get("values")
                .ok_or("Automation item values are missing")?,
        )
        .ok_or("Automation item values are invalid")?;
        if values.keys().any(|field| !scope.field_ids.contains(field)) {
            return Err("Automation item uses an unapproved field");
        }
        if let Some(workflow) = after_map.get("workflow") {
            let (column_id, changed_at) =
                automation_workflow_fields(workflow).ok_or("Automation workflow is invalid")?;
            if column_id != after_parent || changed_at.is_empty() {
                return Err("Automation workflow does not match card placement");
            }
        }
        source_parent = destination.to_owned();
    }
    for (left, _) in rank_siblings {
        let sibling_parent = map_value(left)
            .and_then(placement_parent)
            .ok_or("Automation sibling placement is invalid")?;
        if (sibling_parent != source_parent && sibling_parent != after_parent)
            || !board_columns.contains(&sibling_parent)
        {
            return Err("Automation rank changes exceed the affected board columns");
        }
    }
    Ok(AutomationEffect {
        item_id,
        moved: before_item.is_some() && source_parent != after_parent,
    })
}

fn check_private_task(
    item: &automerge::hydrate::Map,
    id: &str,
    parent: &str,
    inbox: &str,
) -> Result<(), &'static str> {
    if parent != inbox
        || id.is_empty()
        || id.starts_with("automation:")
        || id.starts_with("member-profile:")
        || scalar_string(item.get("title")).is_none_or(|title| title.trim().is_empty())
        || !matches!(
            item.get("archivedAt"),
            None | Some(HydratedValue::Scalar(ScalarValue::Null))
        )
        || item
            .get("placement")
            .and_then(map_value)
            .is_none_or(|placement| {
                placement.len() != 2
                    || scalar_string(placement.get("rank")).is_none_or(|rank| rank.is_empty())
            })
    {
        return Err("Private tasks require an active item in the approved inbox");
    }
    if let Some(lifecycle) = item.get("lifecycle") {
        if !automation_transition_fields(lifecycle, "state")
            .is_some_and(|(state, _)| state == "active")
        {
            return Err("Private tasks must be active");
        }
    }
    Ok(())
}

fn check_automation_source_append(
    source: &HydratedValue,
    card_id: &str,
    existing_card: bool,
    before_entities: &automerge::hydrate::Map,
) -> Result<(), &'static str> {
    let source = map_value(source).ok_or("Automation source is invalid")?;
    if placement_parent(source).as_deref() != Some(card_id) {
        return Err("Automation source must belong to its one affected card");
    }
    let encoded = scalar_string(source.get("data")).ok_or("Automation source data is missing")?;
    let data: serde_json::Value =
        serde_json::from_str(&encoded).map_err(|_| "Automation source data is invalid")?;
    let observation = data
        .get("observation")
        .ok_or("Automation source observation is missing")?;
    let phase = observation.get("phase").and_then(serde_json::Value::as_str);
    if !existing_card && phase == Some("original") {
        return Ok(());
    }
    if existing_card && phase == Some("refresh") {
        let original = observation
            .get("originalRecordId")
            .and_then(serde_json::Value::as_str)
            .ok_or("Automation refresh reference is missing")?;
        if before_entities.contains_key(&format!("application-source:{original}")) {
            return Ok(());
        }
    }
    Err("Automation requires an original with a new card or a refresh of a prior original")
}

fn is_archived(value: Option<&HydratedValue>) -> bool {
    scalar_string(value).is_some()
}

fn maps_match_except(
    before: &automerge::hydrate::Map,
    after: &automerge::hydrate::Map,
    excluded: &str,
) -> bool {
    before.len() - usize::from(before.contains_key(excluded))
        == after.len() - usize::from(after.contains_key(excluded))
        && before
            .iter()
            .filter(|(key, _)| key.as_str() != excluded)
            .all(|(key, value)| after.deref().get(key) == Some(value))
}

fn map_value(value: &HydratedValue) -> Option<&automerge::hydrate::Map> {
    if let HydratedValue::Map(map) = value {
        Some(map)
    } else {
        None
    }
}

/// Item workflow transitions use JSON.stringify in the TypeScript domain layer.
/// Accept that canonical scalar form and historical Automerge maps while keeping
/// the two-field workflow record closed to additional authority-bearing data.
fn automation_workflow_fields(value: &HydratedValue) -> Option<(String, String)> {
    automation_transition_fields(value, "columnId")
}

fn automation_transition_fields(value: &HydratedValue, field: &str) -> Option<(String, String)> {
    let fields = if let Some(map) = map_value(value) {
        if map.len() != 2 {
            return None;
        }
        (
            scalar_string(map.get(field))?,
            scalar_string(map.get("changedAt"))?,
        )
    } else {
        let encoded = scalar_string(Some(value))?;
        let parsed: serde_json::Value = serde_json::from_str(&encoded).ok()?;
        let object = parsed.as_object()?;
        if object.len() != 2 {
            return None;
        }
        (
            object.get(field)?.as_str()?.to_string(),
            object.get("changedAt")?.as_str()?.to_string(),
        )
    };
    if fields.0.is_empty() || fields.1.is_empty() {
        return None;
    }
    Some(fields)
}

fn is_item_map(map: &automerge::hydrate::Map) -> bool {
    matches!(
        map.get("body"),
        Some(HydratedValue::Text(_) | HydratedValue::Scalar(ScalarValue::Str(_)))
    ) && matches!(map.get("values"), Some(HydratedValue::Map(_)))
}

fn placement_parent(map: &automerge::hydrate::Map) -> Option<String> {
    scalar_string(map.get("placement").and_then(map_value)?.get("parentId"))
}

fn entity_has_child(entities: &automerge::hydrate::Map, id: &str) -> bool {
    entities.values().any(|entity| {
        map_value(&entity.value).is_some_and(|map| {
            if placement_parent(map).as_deref() != Some(id) {
                return false;
            }
            match scalar_string(map.get("kind")).as_deref() {
                Some("application_source") => false,
                Some("document") if !is_item_map(map) => {
                    let document_id = scalar_string(map.get("id"));
                    entities.values().any(|child| {
                        map_value(&child.value)
                            .is_some_and(|child_map| placement_parent(child_map) == document_id)
                    })
                }
                _ => true,
            }
        })
    })
}

fn rank_only_item(before: &HydratedValue, after: &HydratedValue) -> bool {
    let (Some(before), Some(after)) = (map_value(before), map_value(after)) else {
        return false;
    };
    if !is_item_map(before)
        || !is_item_map(after)
        || placement_parent(before) != placement_parent(after)
    {
        return false;
    }
    let mut left = before.clone();
    let mut right = after.clone();
    let (
        Some(HydratedValue::Map(mut left_placement)),
        Some(HydratedValue::Map(mut right_placement)),
    ) = (
        left.remove("placement").map(|value| value.value),
        right.remove("placement").map(|value| value.value),
    )
    else {
        return false;
    };
    let left_rank = left_placement.remove("rank");
    let right_rank = right_placement.remove("rank");
    left == right && left_placement == right_placement && left_rank != right_rank
}

fn check_item_delta(
    before: &automerge::hydrate::Map,
    after: &automerge::hydrate::Map,
    allowed_fields: &[String],
) -> Result<(), &'static str> {
    let mut left = before.clone();
    let mut right = after.clone();
    for key in ["updatedAt", "lastActivityAt", "workflow"] {
        left.remove(key);
        right.remove(key);
    }
    let left_values = left.remove("values");
    let right_values = right.remove("values");
    let left_placement = left.remove("placement");
    let right_placement = right.remove("placement");
    if left != right {
        return Err("Automation changed job card content outside approved fields");
    }
    if let (Some(HydratedValue::Map(mut left_values)), Some(HydratedValue::Map(mut right_values))) = (
        left_values.as_ref().map(|value| &value.value).cloned(),
        right_values.as_ref().map(|value| &value.value).cloned(),
    ) {
        let keys = left_values
            .keys()
            .chain(right_values.keys())
            .cloned()
            .collect::<std::collections::HashSet<_>>();
        for key in keys {
            if left_values.get(&key) != right_values.get(&key) && !allowed_fields.contains(&key) {
                return Err("Automation changed an unapproved item field");
            }
            left_values.remove(&key);
            right_values.remove(&key);
        }
        if left_values != right_values {
            return Err("Automation changed an unapproved item field");
        }
    } else if left_values.as_ref().map(|value| &value.value)
        != right_values.as_ref().map(|value| &value.value)
    {
        return Err("Automation item values are invalid");
    }
    if let (Some(HydratedValue::Map(mut left)), Some(HydratedValue::Map(mut right))) = (
        left_placement.as_ref().map(|value| &value.value).cloned(),
        right_placement.as_ref().map(|value| &value.value).cloned(),
    ) {
        left.remove("rank");
        right.remove("rank");
        left.remove("parentId");
        right.remove("parentId");
        if left != right {
            return Err("Automation changed item placement metadata");
        }
    } else if left_placement.as_ref().map(|value| &value.value)
        != right_placement.as_ref().map(|value| &value.value)
    {
        return Err("Automation item placement is invalid");
    }
    Ok(())
}

fn profile_delta_rejection(
    before: Option<&HydratedValue>,
    after: Option<&HydratedValue>,
    person_id: &str,
) -> Option<&'static str> {
    match (before, after) {
        (None, Some(value)) | (Some(value), None) => {
            avatar_profile_invalid_reason(value, person_id)
        }
        (Some(before), Some(after)) => {
            if let Some(reason) = avatar_profile_invalid_reason(before, person_id) {
                return Some(reason);
            }
            if let Some(reason) = avatar_profile_invalid_reason(after, person_id) {
                return Some(reason);
            }
            let (HydratedValue::Map(mut left), HydratedValue::Map(mut right)) =
                (before.clone(), after.clone())
            else {
                return Some("profile record is not a map");
            };
            let previous_data = left.remove("data").map(|value| value.value);
            let next_data = right.remove("data").map(|value| value.value);
            left.remove("updatedAt");
            right.remove("updatedAt");
            (previous_data == next_data || left != right)
                .then_some("profile update changed fields beyond avatar data")
        }
        (None, None) => Some("profile record was not changed"),
    }
}

fn avatar_profile_invalid_reason(value: &HydratedValue, person_id: &str) -> Option<&'static str> {
    let HydratedValue::Map(profile) = value else {
        return Some("profile record is not a map");
    };
    let expected_keys = [
        "id",
        "kind",
        "personId",
        "data",
        "title",
        "placement",
        "archivedAt",
        "createdAt",
        "updatedAt",
    ];
    if profile.len() != expected_keys.len()
        || expected_keys.iter().any(|key| !profile.contains_key(*key))
    {
        return Some("profile fields are missing or unexpected");
    }
    let expected_id = format!("member-profile:{person_id}");
    if scalar_string(profile.get("id")).as_deref() != Some(expected_id.as_str()) {
        return Some("profile id differs from signed actor");
    }
    if scalar_string(profile.get("kind")).as_deref() != Some("member_profile") {
        return Some("profile kind is invalid");
    }
    if scalar_string(profile.get("personId")).as_deref() != Some(person_id) {
        return Some("profile person differs from signed actor");
    }
    if scalar_string(profile.get("title")).as_deref() != Some("Member profile") {
        return Some("profile title is invalid");
    }
    if !matches!(
        profile.get("archivedAt"),
        Some(HydratedValue::Scalar(ScalarValue::Null))
    ) {
        return Some("profile archive marker is invalid");
    }
    if !is_rfc3339(profile.get("createdAt")) {
        return Some("profile creation time is invalid");
    }
    if !is_rfc3339(profile.get("updatedAt")) {
        return Some("profile update time is invalid");
    }
    let Some(HydratedValue::Map(placement)) = profile.get("placement") else {
        return Some("profile placement is invalid");
    };
    if placement.len() != 2
        || !matches!(
            placement.get("parentId"),
            Some(HydratedValue::Scalar(ScalarValue::Null))
        )
        || scalar_string(placement.get("rank")).as_deref() != Some("0/1")
    {
        return Some("profile placement is invalid");
    }
    let Some(data) = scalar_string(profile.get("data")) else {
        return Some("avatar data is missing");
    };
    if !valid_avatar_data(&data) {
        return Some("avatar data is malformed or outside bounds");
    }
    None
}

fn scalar_string(value: Option<&HydratedValue>) -> Option<String> {
    match value? {
        HydratedValue::Scalar(ScalarValue::Str(value)) => Some(value.to_string()),
        HydratedValue::Text(value) => Some(value.to_string()),
        _ => None,
    }
}

fn is_rfc3339(value: Option<&HydratedValue>) -> bool {
    scalar_string(value).is_some_and(|value| {
        time::OffsetDateTime::parse(&value, &time::format_description::well_known::Rfc3339).is_ok()
    })
}

fn valid_avatar_data(value: &str) -> bool {
    let Ok(record) = serde_json::from_str::<serde_json::Value>(value) else {
        return false;
    };
    let Some(object) = record.as_object() else {
        return false;
    };
    if object.len() != 2 {
        return false;
    }
    let Some(changed_at) = object.get("changedAt").and_then(serde_json::Value::as_str) else {
        return false;
    };
    if time::OffsetDateTime::parse(changed_at, &time::format_description::well_known::Rfc3339)
        .is_err()
    {
        return false;
    }
    if object
        .get("avatarData")
        .is_some_and(serde_json::Value::is_null)
    {
        return true;
    }
    let Some(avatar) = object.get("avatarData").and_then(serde_json::Value::as_str) else {
        return false;
    };
    let (encoded, webp) = if let Some(encoded) = avatar.strip_prefix("data:image/webp;base64,") {
        (encoded, true)
    } else if let Some(encoded) = avatar.strip_prefix("data:image/jpeg;base64,") {
        (encoded, false)
    } else {
        return false;
    };
    if encoded.len() > 22_000 || encoded.len() % 4 != 0 {
        return false;
    }
    BASE64.decode(encoded).is_ok_and(|bytes| {
        !bytes.is_empty() && bytes.len() <= 16 * 1024 && avatar_dimensions(&bytes, webp)
    })
}

fn avatar_dimensions(bytes: &[u8], webp: bool) -> bool {
    if webp {
        if bytes.len() < 30 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
            return false;
        }
        if &bytes[12..16] == b"VP8X" {
            return bytes[24..30] == [127, 0, 0, 127, 0, 0];
        }
        if &bytes[12..16] == b"VP8 " {
            let width = u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff;
            let height = u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff;
            return bytes[23..26] == [0x9d, 0x01, 0x2a] && width == 128 && height == 128;
        }
        if &bytes[12..16] == b"VP8L" && bytes.len() >= 25 && bytes[20] == 0x2f {
            let width = 1 + bytes[21] as u32 + (((bytes[22] & 0x3f) as u32) << 8);
            let height = 1
                + (((bytes[22] & 0xc0) as u32) >> 6)
                + ((bytes[23] as u32) << 2)
                + (((bytes[24] & 0x0f) as u32) << 10);
            return width == 128 && height == 128;
        }
        false
    } else {
        jpeg_dimensions(bytes)
    }
}

fn jpeg_dimensions(bytes: &[u8]) -> bool {
    if bytes.len() < 4 || bytes[0..2] != [0xff, 0xd8] {
        return false;
    }
    let mut offset = 2;
    while offset + 3 < bytes.len() {
        if bytes[offset] != 0xff {
            return false;
        }
        let marker = bytes[offset + 1];
        offset += 2;
        if marker == 0xd8 || marker == 0xd9 || (0xd0..=0xd7).contains(&marker) || marker == 0x01 {
            continue;
        }
        let length = u16::from_be_bytes([bytes[offset], bytes[offset + 1]]) as usize;
        if length < 2 || offset + length > bytes.len() {
            return false;
        }
        if matches!(
            marker,
            0xc0 | 0xc1
                | 0xc2
                | 0xc3
                | 0xc5
                | 0xc6
                | 0xc7
                | 0xc9
                | 0xca
                | 0xcb
                | 0xcd
                | 0xce
                | 0xcf
        ) {
            if length < 7 {
                return false;
            }
            let height = u16::from_be_bytes([bytes[offset + 3], bytes[offset + 4]]);
            let width = u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]);
            return width == 128 && height == 128;
        }
        offset += length;
    }
    false
}

#[cfg(test)]
mod tests;
