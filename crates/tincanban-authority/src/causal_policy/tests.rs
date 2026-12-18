use super::*;
use automerge::{
    ObjType,
    transaction::{CommitOptions, Transactable},
};
use meta_mesh_core::causal_admission::{
    CausalAdmissionDecision, CausalAdmissionStatus, evaluate_extension,
};
use meta_mesh_core::{
    DEFAULT_SIGNATURE_DOMAIN, DeviceCertificate, DeviceCertificatePayload, WorkspaceAuthority,
    WorkspaceChangeAuthorization, WorkspaceChangeAuthorizationPayload, WorkspaceGrant,
    WorkspaceGrantPayload, WorkspaceWriteAuthorizationSnapshot, public_key_from_seed,
    public_key_id, sign_device_certificate, sign_json_envelope,
};

mod application_source_tests;
mod automation_source_tests;

fn evaluate_received_extension(
    base_document: &[u8],
    decisions: Vec<CausalAdmissionDecision>,
    input: CausalAdmissionInput,
) -> Result<CausalAdmissionExtension, String> {
    evaluate_extension(
        base_document,
        decisions,
        input,
        &mut TincanbanContentPolicy::default(),
    )
}

fn last_automation_change_allowed(doc: &mut AutoCommit) -> bool {
    let change = doc.get_changes(&[]).pop().unwrap();
    let before = doc.hydrate(&ROOT, Some(change.deps())).unwrap();
    let after = doc.hydrate(&ROOT, Some(&[change.hash()])).unwrap();
    automation_transition_allowed(&before, &after, &automation_scope()).is_ok()
}

fn authority(
    seed: [u8; 32],
    device_seed: [u8; 32],
) -> (WorkspaceAuthority, [u8; 32], String, Vec<DeviceCertificate>) {
    let public_key = public_key_from_seed(&seed).unwrap();
    let person_id = public_key_id(&public_key).unwrap();
    let device_public_key = public_key_from_seed(&device_seed).unwrap();
    let device_id = public_key_id(&device_public_key).unwrap();
    let certificate = sign_device_certificate(
        &seed,
        DeviceCertificatePayload {
            kind: "device-certificate".into(),
            version: 1,
            person_id: person_id.clone(),
            device_id: device_id.clone(),
            device_public_key,
            issuer_certificate_hash: None,
            can_enroll_devices: true,
        },
        &person_id,
        DEFAULT_SIGNATURE_DOMAIN,
    )
    .unwrap();
    (
        WorkspaceAuthority {
            person_id,
            public_key,
            certificates: vec![certificate.clone()],
        },
        device_seed,
        device_id,
        vec![certificate],
    )
}

fn grant(
    owner: &WorkspaceAuthority,
    owner_seed: &[u8; 32],
    editor: &WorkspaceAuthority,
    epoch: u64,
) -> WorkspaceGrant {
    let payload = WorkspaceGrantPayload {
        kind: "workspace-grant".into(),
        version: 1,
        grant_id: format!("editor-{epoch}"),
        workspace_id: "workspace".into(),
        person_id: editor.person_id.clone(),
        role: WorkspaceRole::Editor,
        access_epoch: Some(epoch),

        automation: None,
    };
    let signed = sign_json_envelope(
        owner_seed,
        serde_json::to_value(&payload).unwrap(),
        &owner.person_id,
        DEFAULT_SIGNATURE_DOMAIN,
    )
    .unwrap();
    WorkspaceGrant {
        payload,
        signer_key_id: signed.signer_key_id,
        signature: signed.signature,
    }
}

fn visitor_grant(
    owner: &WorkspaceAuthority,
    owner_seed: &[u8; 32],
    visitor: &WorkspaceAuthority,
) -> WorkspaceGrant {
    let payload = WorkspaceGrantPayload {
        kind: "workspace-grant".into(),
        version: 1,
        grant_id: "visitor-profile".into(),
        workspace_id: "workspace".into(),
        person_id: visitor.person_id.clone(),
        role: WorkspaceRole::Visitor,
        access_epoch: Some(1),

        automation: None,
    };
    let signed = sign_json_envelope(
        owner_seed,
        serde_json::to_value(&payload).unwrap(),
        &owner.person_id,
        DEFAULT_SIGNATURE_DOMAIN,
    )
    .unwrap();
    WorkspaceGrant {
        payload,
        signer_key_id: signed.signer_key_id,
        signature: signed.signature,
    }
}

fn grant_hash(grant: &WorkspaceGrant) -> String {
    let value = serde_json::to_value(grant).unwrap();
    let canonical = meta_mesh_core::canonicalize_json(&value).unwrap();
    URL_SAFE_NO_PAD.encode(Sha256::digest(canonical.as_bytes()))
}

fn change_proof(
    authority: &WorkspaceAuthority,
    device_seed: &[u8; 32],
    device_id: &str,
    certificates: &[DeviceCertificate],
    hashes: &[String],
    grant: Option<WorkspaceGrant>,
) -> IncomingWorkspaceChangeAuthorization {
    let payload = WorkspaceChangeAuthorizationPayload {
        kind: "workspace-changes".into(),
        version: 1,
        workspace_id: "workspace".into(),
        hashes: hashes.to_vec(),
        person_id: authority.person_id.clone(),
        device_id: device_id.into(),
    };
    let signed = sign_json_envelope(
        device_seed,
        serde_json::to_value(&payload).unwrap(),
        device_id,
        DEFAULT_SIGNATURE_DOMAIN,
    )
    .unwrap();
    IncomingWorkspaceChangeAuthorization {
        signed: WorkspaceChangeAuthorization {
            payload,
            signer_key_id: signed.signer_key_id,
            signature: signed.signature,
        },
        public_key: authority.public_key.clone(),
        certificates: certificates.to_vec(),
        grant,
        automation_operation: None,
    }
}

fn change_metadata(grant: &WorkspaceGrant, person_id: &str, device_id: &str) -> String {
    serde_json::json!({
        "kind": "workspace-change-metadata",
        "version": 1,
        "authorityGrantHash": grant_hash(grant),
        "personId": person_id,
        "deviceId": device_id,
        "message": "edit"
    })
    .to_string()
}

fn snapshot(owner: WorkspaceAuthority, document: Vec<u8>) -> WorkspaceWriteAuthorizationSnapshot {
    WorkspaceWriteAuthorizationSnapshot {
        workspace_id: "workspace".into(),
        genesis_owner: owner.clone(),
        genesis_epoch: 1,
        expected_current_owner: owner,
        document,
        ownership_transfers: vec![],
        succession_claims: vec![],
        revocations: vec![],
        device_revocations: vec![],
        departures: vec![],
    }
}

fn write_avatar(doc: &mut AutoCommit, person_id: &str, avatar: Option<&str>) {
    let entities = doc.get(ROOT, "entities").unwrap().unwrap().1;
    let profile_id = format!("member-profile:{person_id}");
    match avatar {
        Some(avatar) => {
            let profile = doc.put_object(entities, profile_id, ObjType::Map).unwrap();
            put_js_text(doc, &profile, "id", &format!("member-profile:{person_id}"));
            put_js_text(doc, &profile, "kind", "member_profile");
            put_js_text(doc, &profile, "personId", person_id);
            put_js_text(
                doc,
                &profile,
                "data",
                &serde_json::json!({
                    "avatarData": avatar, "changedAt": "2026-10-07T10:00:00Z"
                })
                .to_string(),
            );
            put_js_text(doc, &profile, "title", "Member profile");
            doc.put(&profile, "archivedAt", automerge::ScalarValue::Null)
                .unwrap();
            put_js_text(doc, &profile, "createdAt", "2026-10-07T10:00:00Z");
            put_js_text(doc, &profile, "updatedAt", "2026-10-07T10:00:00Z");
            let placement = doc.put_object(&profile, "placement", ObjType::Map).unwrap();
            doc.put(&placement, "parentId", automerge::ScalarValue::Null)
                .unwrap();
            put_js_text(doc, &placement, "rank", "0/1");
        }
        None => {
            doc.delete(entities, profile_id).unwrap();
        }
    }
}

fn put_js_text(doc: &mut AutoCommit, parent: &automerge::ObjId, key: &str, value: &str) {
    let text = doc.put_object(parent, key, ObjType::Text).unwrap();
    doc.splice_text(&text, 0, 0, value).unwrap();
}

fn automation_board() -> AutoCommit {
    let mut doc = AutoCommit::new();
    let entities = doc.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let board = doc.put_object(&entities, "board", ObjType::Map).unwrap();
    put_js_text(&mut doc, &board, "id", "board");
    put_js_text(&mut doc, &board, "kind", "board");
    doc.put(&board, "archivedAt", automerge::ScalarValue::Null)
        .unwrap();
    doc.put(&board, "archiveColumnId", automerge::ScalarValue::Null)
        .unwrap();
    for id in ["lead", "interview", "rejected", "other"] {
        let column = doc.put_object(&entities, id, ObjType::Map).unwrap();
        put_js_text(&mut doc, &column, "id", id);
        put_js_text(&mut doc, &column, "kind", "column");
        doc.put(&column, "archivedAt", automerge::ScalarValue::Null)
            .unwrap();
        let placement = doc.put_object(&column, "placement", ObjType::Map).unwrap();
        put_js_text(&mut doc, &placement, "parentId", "board");
        put_js_text(&mut doc, &placement, "rank", "0/1");
    }
    let field = doc.put_object(&entities, "source", ObjType::Map).unwrap();
    put_js_text(&mut doc, &field, "id", "source");
    put_js_text(&mut doc, &field, "kind", "field");
    let field_placement = doc.put_object(&field, "placement", ObjType::Map).unwrap();
    put_js_text(&mut doc, &field_placement, "parentId", "board");
    put_js_text(&mut doc, &field_placement, "rank", "0/1");
    doc.commit();
    doc
}

fn write_automation_item(doc: &mut AutoCommit, id: &str, parent_id: &str, change_root: bool) {
    write_automation_item_with_message(doc, id, parent_id, change_root, None);
}

fn write_automation_item_with_message(
    doc: &mut AutoCommit,
    id: &str,
    parent_id: &str,
    change_root: bool,
    message: Option<String>,
) {
    let entities = doc.get(ROOT, "entities").unwrap().unwrap().1;
    let item = doc.put_object(entities, id, ObjType::Map).unwrap();
    put_js_text(doc, &item, "id", id);
    put_js_text(doc, &item, "title", "Company");
    put_js_text(doc, &item, "body", "Job description");
    doc.put(&item, "archivedAt", automerge::ScalarValue::Null)
        .unwrap();
    let values = doc.put_object(&item, "values", ObjType::Map).unwrap();
    put_js_text(doc, &values, "source", "website");
    let placement = doc.put_object(&item, "placement", ObjType::Map).unwrap();
    put_js_text(doc, &placement, "parentId", parent_id);
    put_js_text(doc, &placement, "rank", "0/1");
    if change_root {
        put_js_text(doc, &ROOT, "title", "tampered workspace");
    }
    match message {
        Some(message) => {
            doc.commit_with(CommitOptions::default().with_message(message));
        }
        None => {
            doc.commit();
        }
    }
}

fn automation_scope() -> BoardAutomationScope {
    BoardAutomationScope::read(&automation_grant_scope(1)).unwrap()
}

fn automation_grant_scope(version: u8) -> AutomationGrantScope {
    serde_json::from_value(serde_json::json!({
        "version": version,
        "boardId": "board",
        "columns": {"lead": "lead", "interview": "interview", "rejected": "rejected"},
        "fieldIds": ["source"],
        "expiresAt": 1_900_000_000_000_u64,
    }))
    .unwrap()
}

#[test]
fn legacy_applied_column_is_distinct_and_its_wire_shape_survives() {
    let mut raw = serde_json::to_value(automation_grant_scope(1)).unwrap();
    raw["columns"]["applied"] = serde_json::json!("applied");
    let scope: AutomationGrantScope = serde_json::from_value(raw.clone()).unwrap();
    assert_eq!(serde_json::to_value(&scope).unwrap(), raw);
    let AutomationColumns::Jobs(columns) = BoardAutomationScope::read(&scope).unwrap().columns
    else {
        panic!("Job scope expected");
    };
    assert_eq!(columns.applied.as_deref(), Some("applied"));

    for invalid in [serde_json::json!("lead"), serde_json::Value::Null] {
        raw["columns"]["applied"] = invalid;
        let scope = serde_json::from_value(raw.clone()).unwrap();
        assert!(BoardAutomationScope::read(&scope).is_err());
    }
}

fn board_only_automation_roots() -> (serde_json::Value, serde_json::Value) {
    let mut entities = serde_json::Map::new();
    entities.insert(
        "board".into(),
        serde_json::json!({"id":"board","kind":"board","archivedAt":null,"archiveColumnId":null}),
    );
    for id in ["lead", "interview", "rejected", "other"] {
        entities.insert(
            id.into(),
            serde_json::json!({"id":id,"kind":"column","archivedAt":null,"placement":{"parentId":"board","rank":"0/1"}}),
        );
    }
    entities.insert(
        "source".into(),
        serde_json::json!({"id":"source","kind":"field","placement":{"parentId":"board","rank":"0/1"}}),
    );
    let before = serde_json::json!({"entities":entities});
    let mut after = before.clone();
    after["entities"]["new-card"] = serde_json::json!({
        "id":"new-card", "title":"Company", "body":"Job description",
        "values":{"source":"website"}, "placement":{"parentId":"lead","rank":"0/1"},
        "archivedAt":null
    });
    (before, after)
}

fn private_task_scope() -> AutomationGrantScope {
    serde_json::from_value(serde_json::json!({
        "version":1,"boardId":"board","columns":{"inbox":"lead"},"fieldIds":[],
        "membership":{"version":1,"definitionId":"private-task"}
    }))
    .unwrap()
}

#[test]
fn private_task_scope_requires_exact_membership_claims_and_cannot_publish() {
    let scope = private_task_scope();
    let raw = serde_json::to_value(&scope).unwrap();
    assert!(BoardAutomationScope::read(&scope).is_ok());
    assert!(
        crate::public_projection::validate_automation_publication_scope(&scope, "board", 0)
            .is_err()
    );
    for (field, invalid) in [
        ("columns", serde_json::json!({"inbox":""})),
        ("columns", serde_json::json!({"inbox":" "})),
        ("boardId", serde_json::json!("x".repeat(257))),
        (
            "columns",
            serde_json::json!({"inbox":"lead","lead":"lead","interview":"interview","rejected":"rejected"}),
        ),
        ("version", serde_json::json!(2)),
        ("fieldIds", serde_json::json!(["source"])),
        ("expiresAt", serde_json::json!(123)),
        ("membership", serde_json::Value::Null),
    ] {
        let mut bad = raw.clone();
        bad[field] = invalid;
        assert!(
            BoardAutomationScope::read(&serde_json::from_value(bad).unwrap()).is_err(),
            "{field}"
        );
    }
}

#[test]
fn private_task_can_only_create_one_active_card_in_its_private_inbox() {
    use serde_json::json;
    let scope = BoardAutomationScope::read(&private_task_scope()).unwrap();
    let (mut before, mut after) = board_only_automation_roots();
    let task = &mut after["entities"]["new-card"];
    task["values"] = json!({});
    task["lifecycle"] = json!(r#"{"state":"active","changedAt":"now"}"#);
    task["workflow"] = json!(r#"{"columnId":"lead","changedAt":"now"}"#);
    let mut existing = task.clone();
    existing["id"] = json!("existing");
    before["entities"]["existing"] = existing.clone();
    after["entities"]["existing"] = existing;
    let check = |left: &serde_json::Value, right: &serde_json::Value| {
        validate_automation_board_transition(left, right, &scope)
    };
    check(&before, &after).unwrap();
    for (path, value) in [
        ("/entities/new-card/placement/parentId", json!("other")),
        ("/entities/new-card/values", json!({"source":"website"})),
        ("/entities/new-card/archivedAt", json!("now")),
        (
            "/entities/new-card/lifecycle",
            json!({"state":"archived","changedAt":"now"}),
        ),
        (
            "/entities/new-card/workflow",
            json!({"columnId":"other","changedAt":"now"}),
        ),
        ("/entities/existing/placement/rank", json!("9/1")),
        ("/entities/existing/placement/parentId", json!("other")),
        ("/entities/existing/body", json!("overwrite")),
    ] {
        let mut invalid = after.clone();
        *invalid.pointer_mut(path).unwrap() = value;
        assert!(check(&before, &invalid).is_err(), "{path}");
    }
    for (entity, field, value) in [
        ("board", "publicationOrigin", json!("https://example.com")),
        ("board", "archiveColumnId", json!("lead")),
        ("lead", "archive", json!(true)),
        ("lead", "archivedAt", json!("now")),
        (
            "lead",
            "placement",
            json!({"parentId":"other","rank":"0/1"}),
        ),
    ] {
        let mut left = before.clone();
        let mut right = after.clone();
        left["entities"][entity][field] = value.clone();
        right["entities"][entity][field] = value;
        assert!(check(&left, &right).is_err(), "{entity}.{field}");
    }
    let mut two = after.clone();
    two["entities"]["extra"] = after["entities"]["new-card"].clone();
    two["entities"]["extra"]["id"] = json!("extra");
    assert!(check(&before, &two).is_err());
    let mut moved = before.clone();
    moved["entities"]["existing"]["placement"]["parentId"] = json!("interview");
    assert!(check(&before, &moved).is_err());
    let mut source = after.clone();
    source["entities"]["application-source:new"] = json!({"kind":"application_source"});
    assert!(check(&before, &source).is_err());
    after["chat"] = json!({"message":"unapproved"});
    assert!(check(&before, &after).is_err());
}

#[test]
fn public_board_only_automation_validator_reuses_transition_policy() {
    let (before, after) = board_only_automation_roots();
    assert!(
        validate_automation_board_transition(&before, &after, &automation_scope()).is_ok(),
        "a valid Lead creation must pass without Automerge history"
    );

    let mut changed_workspace_settings = after.clone();
    changed_workspace_settings["title"] = serde_json::json!("tampered workspace");
    let error = validate_automation_board_transition(
        &before,
        &changed_workspace_settings,
        &automation_scope(),
    )
    .unwrap_err();
    assert!(error.contains("workspace settings or schema"));

    let mut before_move = before.clone();
    before_move["entities"]["existing-card"] = serde_json::json!({
        "id":"existing-card", "title":"Company", "body":"Job description",
        "values":{"source":"website"}, "placement":{"parentId":"other","rank":"0/1"},
        "archivedAt":null
    });
    let mut changed_card = before_move.clone();
    changed_card["entities"]["existing-card"]["placement"]["parentId"] =
        serde_json::json!("interview");
    changed_card["entities"]["existing-card"]["title"] = serde_json::json!("rewritten");
    let error =
        validate_automation_board_transition(&before_move, &changed_card, &automation_scope())
            .unwrap_err();
    assert!(error.contains("content outside approved fields"));
}

#[test]
fn board_only_automation_validator_accepts_coalesced_safe_cards_and_rejects_mixed_effects() {
    let (before, _) = board_only_automation_roots();
    let mut after = before.clone();
    for id in ["first-card", "second-card"] {
        after["entities"][id] = serde_json::json!({
            "id":id, "title":"Company", "body":"Job description",
            "values":{"source":"website"}, "placement":{"parentId":"lead","rank":"0/1"},
            "archivedAt":null
        });
    }
    assert!(validate_automation_board_transitions(&before, &after, &automation_scope()).is_ok());

    let card = |id: &str, rank: &str| {
        serde_json::json!({
            "id":id, "title":"Company", "body":"Job description",
            "values":{"source":"website"}, "placement":{"parentId":"other","rank":rank},
            "archivedAt":null
        })
    };
    let mut before_move = before.clone();
    before_move["entities"]["moving-card"] = card("moving-card", "0/1");
    before_move["entities"]["sibling-card"] = card("sibling-card", "1/1");
    let mut after_move = before_move.clone();
    after_move["entities"]["moving-card"]["placement"]["parentId"] = serde_json::json!("interview");
    after_move["entities"]["sibling-card"]["placement"]["rank"] = serde_json::json!("0/1");
    assert!(
        validate_automation_board_transitions(&before_move, &after_move, &automation_scope())
            .is_ok()
    );

    let mut before_with_existing = before.clone();
    before_with_existing["entities"]["existing-card"] = serde_json::json!({
        "id":"existing-card", "title":"Company", "body":"Job description",
        "values":{"source":"website"}, "placement":{"parentId":"other","rank":"0/1"},
        "archivedAt":null
    });
    let mut mixed = after;
    mixed["entities"]["existing-card"] = before_with_existing["entities"]["existing-card"].clone();
    mixed["entities"]["existing-card"]["placement"]["parentId"] = serde_json::json!("interview");
    mixed["entities"]["existing-card"]["body"] = serde_json::json!("rewritten narrative");
    assert!(
        validate_automation_board_transitions(&before_with_existing, &mixed, &automation_scope())
            .is_err()
    );
}

#[test]
fn automation_semantics_allow_lead_creation_and_reject_root_mutation() {
    for (change_root, expected) in [(false, true), (true, false)] {
        let mut doc = automation_board();
        let dependencies = doc.get_heads();
        write_automation_item(&mut doc, "new-card", "lead", change_root);
        assert_eq!(
            last_automation_change_allowed(&mut doc),
            expected,
            "base heads {dependencies:?}"
        );
    }
}

#[test]
fn automation_semantics_allow_status_move_and_reject_narrative_edit() {
    for (edit_title, expected) in [(false, true), (true, false)] {
        let mut doc = automation_board();
        write_automation_item(&mut doc, "existing-card", "other", false);
        let entities = doc.get(ROOT, "entities").unwrap().unwrap().1;
        let item = doc.get(entities, "existing-card").unwrap().unwrap().1;
        let placement = doc.get(&item, "placement").unwrap().unwrap().1;
        doc.put(&placement, "parentId", "interview").unwrap();
        if edit_title {
            doc.put(&item, "title", "changed narrative").unwrap();
        }
        doc.commit();
        assert_eq!(last_automation_change_allowed(&mut doc), expected);
    }
}

#[test]
fn automation_semantics_accept_json_encoded_workflow_from_domain_commands() {
    let mut doc = automation_board();
    write_automation_item(&mut doc, "existing-card", "other", false);
    let entities = doc.get(ROOT, "entities").unwrap().unwrap().1;
    let item = doc.get(entities, "existing-card").unwrap().unwrap().1;
    let placement = doc.get(&item, "placement").unwrap().unwrap().1;
    doc.put(&placement, "parentId", "interview").unwrap();
    doc.put(
        &item,
        "workflow",
        r#"{"columnId":"interview","changedAt":"2026-10-08T12:00:00.000Z"}"#,
    )
    .unwrap();
    doc.commit();

    assert!(
        last_automation_change_allowed(&mut doc),
        "canonical JSON-string workflow written by setItemWorkflow must validate"
    );
}

#[test]
fn concurrent_human_move_wins_over_automation_move_in_causal_projection() {
    let (owner, owner_device_seed, owner_device_id, owner_certs) = authority([101; 32], [102; 32]);
    let (automation, automation_device_seed, automation_device_id, automation_certs) =
        authority([103; 32], [104; 32]);
    let mut base = automation_board();
    let owner_metadata = serde_json::json!({
        "kind": "workspace-change-metadata", "version": 1,
        "transactionId": "seed-card", "action": "createItem", "entityIds": ["card"],
        "personId": owner.person_id, "deviceId": owner_device_id,
    })
    .to_string();
    write_automation_item_with_message(&mut base, "card", "other", false, Some(owner_metadata));
    let base_heads = base.get_heads();
    let automation_grant_payload = WorkspaceGrantPayload {
        kind: "workspace-grant".into(),
        version: 1,
        grant_id: "automation-current".into(),
        workspace_id: "workspace".into(),
        person_id: automation.person_id.clone(),
        role: WorkspaceRole::Automation,
        access_epoch: Some(1),
        automation: Some(automation_grant_scope(1)),
    };
    let automation_grant = {
        let signed = sign_json_envelope(
            &[101; 32],
            serde_json::to_value(&automation_grant_payload).unwrap(),
            &owner.person_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        WorkspaceGrant {
            payload: automation_grant_payload,
            signer_key_id: signed.signer_key_id,
            signature: signed.signature,
        }
    };

    let mut human_branch = base.fork();
    let entities = human_branch.get(ROOT, "entities").unwrap().unwrap().1;
    let item = human_branch.get(entities, "card").unwrap().unwrap().1;
    let placement = human_branch.get(&item, "placement").unwrap().unwrap().1;
    human_branch
        .put(&placement, "parentId", "rejected")
        .unwrap();
    let human_metadata = serde_json::json!({
        "kind": "workspace-change-metadata", "version": 1,
        "transactionId": "human-move", "action": "moveEntity", "entityIds": ["card"],
        "personId": owner.person_id, "deviceId": owner_device_id,
    })
    .to_string();
    human_branch.commit_with(CommitOptions::default().with_message(human_metadata));
    let human_change = human_branch.get_changes(&base_heads).remove(0);

    let mut automation_branch = base.fork();
    let entities = automation_branch.get(ROOT, "entities").unwrap().unwrap().1;
    let item = automation_branch.get(entities, "card").unwrap().unwrap().1;
    let placement = automation_branch
        .get(&item, "placement")
        .unwrap()
        .unwrap()
        .1;
    automation_branch
        .put(&placement, "parentId", "interview")
        .unwrap();
    let automation_metadata = serde_json::json!({
        "kind": "workspace-change-metadata", "version": 1,
        "transactionId": "automation-move", "action": "moveEntity", "entityIds": ["card"],
        "personId": automation.person_id, "deviceId": automation_device_id,
        "authorityGrantHash": grant_hash(&automation_grant),
    })
    .to_string();
    automation_branch.commit_with(CommitOptions::default().with_message(automation_metadata));
    let automation_change = automation_branch.get_changes(&base_heads).remove(0);

    let mut raw_union = base.fork();
    raw_union
        .apply_changes(vec![human_change.clone(), automation_change.clone()])
        .unwrap();
    let all_base_hashes = base
        .get_changes(&[])
        .iter()
        .map(|change| change.hash().to_string())
        .collect::<Vec<_>>();
    let human_hash = human_change.hash().to_string();
    let automation_hash = automation_change.hash().to_string();
    let input = CausalAdmissionInput {
        records: vec![
            change_proof(
                &owner,
                &owner_device_seed,
                &owner_device_id,
                &owner_certs,
                &all_base_hashes,
                None,
            ),
            change_proof(
                &owner,
                &owner_device_seed,
                &owner_device_id,
                &owner_certs,
                std::slice::from_ref(&human_hash),
                None,
            ),
            change_proof(
                &automation,
                &automation_device_seed,
                &automation_device_id,
                &automation_certs,
                std::slice::from_ref(&automation_hash),
                Some(automation_grant),
            ),
        ],
        snapshot: snapshot(owner.clone(), raw_union.save()),
        pending_change_bytes: vec![],
        now_ms: 100,
    };
    let base_document = base.save();
    let admitted_base = evaluate(CausalAdmissionInput {
        records: vec![input.records[0].clone()],
        snapshot: snapshot(owner, base_document.clone()),
        pending_change_bytes: vec![],
        now_ms: 100,
    })
    .unwrap();
    let extension =
        evaluate_received_extension(&base_document, admitted_base.decisions, input.clone())
            .unwrap();
    let result = evaluate(input).unwrap();
    assert_eq!(extension.evaluated_changes, 2);
    assert_eq!(extension.plan.decisions, result.decisions);
    assert_eq!(
        AutoCommit::load(&extension.plan.authorized_document)
            .unwrap()
            .get_heads(),
        AutoCommit::load(&result.authorized_document)
            .unwrap()
            .get_heads()
    );
    assert!(matches!(
        result
            .decisions
            .iter()
            .find(|decision| decision.hash == human_hash)
            .unwrap()
            .status,
        CausalAdmissionStatus::Admitted {
            role: WorkspaceRole::Owner
        }
    ));
    assert!(
        matches!(
            result
                .decisions
                .iter()
                .find(|decision| decision.hash == automation_hash)
                .unwrap()
                .status,
            CausalAdmissionStatus::Quarantined { .. }
        ),
        "concurrent human move must quarantine stale automation proposal"
    );
    let projected = AutoCommit::load(&result.authorized_document).unwrap();
    let entities = projected.get(ROOT, "entities").unwrap().unwrap().1;
    let item = projected.get(entities, "card").unwrap().unwrap().1;
    let placement = projected.get(&item, "placement").unwrap().unwrap().1;
    let parent_value = projected.get(&placement, "parentId").unwrap().unwrap().0;
    assert_eq!(
        serde_json::from_str::<String>(&parent_value.to_string()).unwrap(),
        "rejected"
    );
}

fn visitor_avatar_document(
    mixed_root: bool,
    foreign_profile: bool,
    remove_avatar: bool,
) -> (
    WorkspaceAuthority,
    AutoCommit,
    Vec<IncomingWorkspaceChangeAuthorization>,
    String,
) {
    let (owner, owner_seed, owner_device_id, owner_certs) = authority([81; 32], [82; 32]);
    let (visitor, visitor_device_seed, visitor_device_id, visitor_certs) =
        authority([83; 32], [84; 32]);
    let grant = visitor_grant(&owner, &[81; 32], &visitor);
    let mut doc = AutoCommit::new();
    doc.put_object(ROOT, "entities", ObjType::Map).unwrap();
    doc.put(ROOT, "title", "Workspace").unwrap();
    doc.commit();
    let genesis = doc
        .get_changes(&[])
        .into_iter()
        .next()
        .unwrap()
        .hash()
        .to_string();
    let genesis_record = change_proof(
        &owner,
        &owner_seed,
        &owner_device_id,
        &owner_certs,
        &[genesis.clone()],
        None,
    );
    write_avatar(
        &mut doc,
        &visitor.person_id,
        Some("data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAfwAAfwAA"),
    );
    if mixed_root {
        doc.put(ROOT, "title", "Injected title").unwrap();
    }
    if foreign_profile {
        write_avatar(
            &mut doc,
            &owner.person_id,
            Some("data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAfwAAfwAA"),
        );
    }
    let visitor_metadata = || {
        serde_json::json!({
        "kind": "workspace-change-metadata", "version": 1,
        "personId": visitor.person_id, "deviceId": visitor_device_id,
        "action": "setMemberAvatar", "entityIds": [format!("member-profile:{}", visitor.person_id)]
    }).to_string()
    };
    doc.commit_with(CommitOptions::default().with_message(visitor_metadata()));
    if remove_avatar {
        write_avatar(&mut doc, &visitor.person_id, None);
        doc.commit_with(CommitOptions::default().with_message(visitor_metadata()));
    }
    let visitor_changes = doc
        .get_changes(&[])
        .into_iter()
        .map(|change| change.hash().to_string())
        .filter(|hash| hash != &genesis)
        .collect::<Vec<_>>();
    let visitor_record = change_proof(
        &visitor,
        &visitor_device_seed,
        &visitor_device_id,
        &visitor_certs,
        &visitor_changes,
        Some(grant.clone()),
    );
    (
        owner,
        doc,
        vec![genesis_record, visitor_record],
        visitor.person_id,
    )
}

#[test]
fn visitor_avatar_change_is_admitted_but_mixed_and_foreign_profile_changes_are_quarantined() {
    for (mixed_root, foreign_profile, remove_avatar, admitted) in [
        (false, false, false, true),
        (false, false, true, true),
        (true, false, false, false),
        (false, true, false, false),
    ] {
        let (owner, mut doc, records, _) =
            visitor_avatar_document(mixed_root, foreign_profile, remove_avatar);
        let plan = evaluate(CausalAdmissionInput {
            records,
            snapshot: snapshot(owner, doc.save()),
            pending_change_bytes: vec![],
            now_ms: 0,
        })
        .unwrap();
        let visitor_decisions = plan
            .decisions
            .iter()
            .filter(|decision| {
                matches!(
                    decision.status,
                    CausalAdmissionStatus::Admitted {
                        role: WorkspaceRole::Visitor
                    }
                ) || matches!(decision.status, CausalAdmissionStatus::Quarantined { .. })
            })
            .collect::<Vec<_>>();
        assert!(!visitor_decisions.is_empty());
        assert!(visitor_decisions.iter().all(|decision| matches!(
            decision.status,
            CausalAdmissionStatus::Admitted { .. }
        ) == admitted));
        if remove_avatar {
            assert_eq!(visitor_decisions.len(), 2);
        }
    }
}

#[test]
fn avatar_payload_requires_bounded_128_pixel_image_headers() {
    let data = |avatar_data: &str| {
        serde_json::json!({
            "avatarData": avatar_data, "changedAt": "2026-10-07T10:00:00Z"
        })
        .to_string()
    };
    assert!(valid_avatar_data(&data(
        "data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAfwAAfwAA"
    )));
    assert!(!valid_avatar_data(&data(
        "data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAPwAAfwAA"
    )));
    assert!(!valid_avatar_data(&data("data:image/webp;base64,AA==")));
}

#[test]
fn identity_photo_removal_accepts_a_timestamped_null_avatar_but_not_other_payloads() {
    assert!(valid_avatar_data(
        r#"{"avatarData":null,"changedAt":"2026-10-09T14:00:00.000Z"}"#
    ));
    assert!(!valid_avatar_data(
        r#"{"avatarData":null,"changedAt":"invalid"}"#
    ));
    assert!(!valid_avatar_data(
        r#"{"avatarData":null,"changedAt":"2026-10-09T14:00:00.000Z","owner":true}"#
    ));
}

fn document_with_editor_change(
    grant: &WorkspaceGrant,
    editor: &WorkspaceAuthority,
    editor_device_id: &str,
) -> (AutoCommit, String, String) {
    let mut doc = AutoCommit::new();
    doc.put(ROOT, "genesis", "owner").unwrap();
    doc.commit();
    let genesis = doc.get_heads()[0].to_string();
    doc.put(ROOT, "editor", "edit").unwrap();
    doc.commit_with(CommitOptions::default().with_message(change_metadata(
        grant,
        &editor.person_id,
        editor_device_id,
    )));
    let editor_change = doc
        .get_changes(&[])
        .iter()
        .map(|change| change.hash().to_string())
        .find(|hash| hash != &genesis)
        .unwrap();
    (doc, genesis, editor_change)
}

#[test]
fn given_editor_or_visitor_suffix_when_extending_admission_then_match_full_policy() {
    let (owner, owner_seed, owner_device, owner_certificates) = authority([105; 32], [106; 32]);
    let (editor, editor_seed, editor_device, editor_certificates) = authority([107; 32], [108; 32]);
    let editor_grant = grant(&owner, &[105; 32], &editor, 1);
    let (mut document, genesis, edit) =
        document_with_editor_change(&editor_grant, &editor, &editor_device);
    let records = vec![
        change_proof(
            &owner,
            &owner_seed,
            &owner_device,
            &owner_certificates,
            &[genesis],
            None,
        ),
        change_proof(
            &editor,
            &editor_seed,
            &editor_device,
            &editor_certificates,
            &[edit],
            Some(editor_grant),
        ),
    ];
    compare_extension_from_genesis(owner, &mut document, records);
    let (owner, mut document, records, _) = visitor_avatar_document(false, false, true);
    compare_extension_from_genesis(owner, &mut document, records);
}

fn compare_extension_from_genesis(
    owner: WorkspaceAuthority,
    document: &mut AutoCommit,
    records: Vec<IncomingWorkspaceChangeAuthorization>,
) {
    let root = document
        .get_changes_meta(&[])
        .into_iter()
        .find(|change| change.deps.is_empty())
        .unwrap()
        .hash;
    let mut base_document = document.fork_at(&[root]).unwrap();
    let base_document = base_document.save();
    let base = evaluate(CausalAdmissionInput {
        records: vec![records[0].clone()],
        snapshot: snapshot(owner.clone(), base_document.clone()),
        pending_change_bytes: vec![],
        now_ms: 0,
    })
    .unwrap();
    let input = CausalAdmissionInput {
        records,
        snapshot: snapshot(owner, document.save()),
        pending_change_bytes: vec![],
        now_ms: 0,
    };
    let full = evaluate(input.clone()).unwrap();
    let extension = evaluate_received_extension(&base_document, base.decisions, input).unwrap();
    assert_eq!(extension.reused_changes, 1);
    assert_eq!(extension.evaluated_changes, full.decisions.len() - 1);
    assert_eq!(extension.plan.decisions, full.decisions);
    assert_eq!(extension.plan.verified_authorizations, full.verified_authorizations);
    assert_eq!(extension.plan.authorized_document, full.authorized_document);
    assert_eq!(extension.plan.history_pressure, full.history_pressure);
    assert!(full.history_pressure.is_some());
}
