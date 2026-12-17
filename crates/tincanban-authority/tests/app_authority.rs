use automerge::{
    ActorId, AutoCommit, ObjType, ROOT, ScalarValue,
    transaction::{CommitOptions, Transactable},
};
use meta_mesh_core::{
    AppAuthority, DEFAULT_SIGNATURE_DOMAIN, IncomingWorkspaceChangeAuthorization,
};
use meta_mesh_workspace::{
    Effect, Event, Participant, WorkspaceEngine,
    test_support::{NOW_MS, handshake, identity, member, signed, snapshot, workspace_config},
};
use serde_json::json;
use tincanban_authority::{TincanbanAuthority, TincanbanCommand};

#[test]
fn editor_can_edit_cards_and_title_but_cannot_change_board_structure() {
    let (owner, owner_device) = identity(21, 22);
    let (editor, editor_device) = member(&owner, 23, 24, "editor");
    let mut document = AutoCommit::new().with_actor(ActorId::from(owner_device.as_bytes()));
    document.put(ROOT, "id", "workspace").unwrap();
    document
        .put(ROOT, "ownerPersonId", owner.identity.person_id.as_str())
        .unwrap();
    document.put(ROOT, "title", "Board").unwrap();
    let entities = document.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let column = document
        .put_object(&entities, "column", ObjType::Map)
        .unwrap();
    document.put(&column, "kind", "column").unwrap();
    document.put(&column, "title", "Inbox").unwrap();
    let settings = document.put_object(ROOT, "settings", ObjType::Map).unwrap();
    document.put(&settings, "mode", "original").unwrap();
    let (_, genesis) = signed_change(&mut document, &owner, &owner_device, "createWorkspace");
    let mut engine = WorkspaceEngine::import_signed_history(
        TincanbanAuthority::default(),
        workspace_config(&editor, &editor_device, false),
        meta_mesh_core::WorkspaceWriteAuthorizationSnapshot {
            document: document.save(),
            ..snapshot(&owner)
        },
        vec![genesis],
        NOW_MS,
    )
    .unwrap();
    document.set_actor(ActorId::from(editor_device.as_bytes()));
    document.put(ROOT, "title", "Renamed").unwrap();
    let (change, proof) = signed_change(&mut document, &editor, &editor_device, "renameWorkspace");
    engine.commit_signed_change(change, proof, NOW_MS).unwrap();

    let item = document
        .put_object(&entities, "card", ObjType::Map)
        .unwrap();
    document.put(&item, "id", "card").unwrap();
    document.put(&item, "title", "Accepted card").unwrap();
    document.put(&item, "body", "").unwrap();
    document.put_object(&item, "values", ObjType::Map).unwrap();
    let placement = document
        .put_object(&item, "placement", ObjType::Map)
        .unwrap();
    document.put(&placement, "parentId", "column").unwrap();
    let (change, proof) = signed_change(&mut document, &editor, &editor_device, "createItem");
    engine.commit_signed_change(change, proof, NOW_MS).unwrap();

    let saved = engine.checkpoint().unwrap();
    for (object, key, value, reason) in [
        (
            settings,
            "mode",
            "changed",
            "Only the owner can edit board structure",
        ),
        (
            column,
            "title",
            "Changed column",
            "Only the owner can edit board structure",
        ),
        (placement, "parentId", "missing", "Invalid item parent"),
    ] {
        let mut candidate = document
            .fork()
            .with_actor(ActorId::from(editor_device.as_bytes()));
        candidate.put(&object, key, value).unwrap();
        let (change, proof) =
            signed_change(&mut candidate, &editor, &editor_device, "unauthorizedEdit");
        assert_eq!(
            engine
                .commit_signed_change(change, proof, NOW_MS)
                .unwrap_err(),
            reason
        );
        assert_eq!(engine.checkpoint().unwrap(), saved);
    }
}

#[test]
fn visitor_avatar_survives_restart_and_reaches_the_owner() {
    let (owner, owner_device) = identity(21, 22);
    let (visitor, visitor_device) = member(&owner, 23, 24, "visitor");
    let trusted = snapshot(&owner);
    let owner_config = workspace_config(&owner, &owner_device, false);
    let visitor_config = workspace_config(&visitor, &visitor_device, false);
    let mut document = AutoCommit::new().with_actor(ActorId::from(owner_device.as_bytes()));
    document.put(ROOT, "id", "workspace").unwrap();
    document
        .put(ROOT, "ownerPersonId", owner.identity.person_id.as_str())
        .unwrap();
    document.put(ROOT, "title", "Owner board").unwrap();
    let entities = document.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let (_, genesis) = signed_change(&mut document, &owner, &owner_device, "createWorkspace");
    let trusted = meta_mesh_core::WorkspaceWriteAuthorizationSnapshot {
        document: document.save(),
        ..trusted
    };
    let mut reader = WorkspaceEngine::import_signed_history(
        TincanbanAuthority::default(),
        owner_config,
        trusted.clone(),
        vec![genesis.clone()],
        NOW_MS,
    )
    .unwrap();
    let mut writer = WorkspaceEngine::import_signed_history(
        TincanbanAuthority::default(),
        visitor_config.clone(),
        trusted,
        vec![genesis],
        NOW_MS,
    )
    .unwrap();
    document.set_actor(ActorId::from(visitor_device.as_bytes()));
    let mut forbidden = document
        .fork()
        .with_actor(ActorId::from(visitor_device.as_bytes()));
    forbidden.put(ROOT, "title", "Forbidden").unwrap();
    let (bytes, proof) =
        signed_change(&mut forbidden, &visitor, &visitor_device, "renameWorkspace");
    let before = writer.checkpoint().unwrap();
    assert!(writer.commit_signed_change(bytes, proof, NOW_MS).is_err());
    assert_eq!(writer.checkpoint().unwrap(), before);

    let profile_id = format!("member-profile:{}", visitor.identity.person_id);
    let profile = document
        .put_object(entities, &profile_id, ObjType::Map)
        .unwrap();
    let avatar = "data:image/webp;base64,UklGRhYAAABXRUJQVlA4WAoAAAAAAAAAfwAAfwAA";
    let date = "2026-10-07T10:00:00Z";
    let data = json!({ "avatarData": avatar, "changedAt": date }).to_string();
    for (field, value) in [
        ("id", profile_id.as_str()),
        ("kind", "member_profile"),
        ("personId", visitor.identity.person_id.as_str()),
        ("data", data.as_str()),
        ("title", "Member profile"),
        ("createdAt", date),
        ("updatedAt", date),
    ] {
        let text = document.put_object(&profile, field, ObjType::Text).unwrap();
        document.splice_text(&text, 0, 0, value).unwrap();
    }
    document
        .put(&profile, "archivedAt", ScalarValue::Null)
        .unwrap();
    let placement = document
        .put_object(&profile, "placement", ObjType::Map)
        .unwrap();
    document
        .put(&placement, "parentId", ScalarValue::Null)
        .unwrap();
    let rank = document
        .put_object(&placement, "rank", ObjType::Text)
        .unwrap();
    document.splice_text(&rank, 0, 0, "0/1").unwrap();
    let (bytes, proof) = signed_change(&mut document, &visitor, &visitor_device, "setMemberAvatar");
    writer.commit_signed_change(bytes, proof, NOW_MS).unwrap();
    let mut writer = WorkspaceEngine::restore(
        TincanbanAuthority::default(),
        visitor_config,
        &writer.checkpoint().unwrap(),
        NOW_MS,
    )
    .unwrap();
    assert_eq!(
        writer.project_state().unwrap()["entities"][&profile_id]["data"],
        data
    );
    writer
        .dispatch(
            Event::PeerRoute {
                endpoint: "owner".into(),
                handshake: handshake(&owner, &owner_device, "owner", "tab"),
            },
            NOW_MS,
        )
        .unwrap();
    // Import queues the signed genesis for delivery alongside the new avatar.
    for now in [NOW_MS, NOW_MS + 10_000] {
        let effects = writer.dispatch(Event::Tick, now).unwrap();
        let [
            Effect::SendPeer {
                device,
                endpoint,
                id,
                frame,
            },
        ] = effects.as_slice()
        else {
            panic!("Expected one pending frame, got {effects:?}");
        };
        let replies = reader
            .dispatch(
                Event::PeerFrame {
                    endpoint: "visitor".into(),
                    handshake: handshake(&visitor, &visitor_device, "visitor", "tab"),
                    id: id.clone(),
                    frame: frame.clone(),
                    retain_departure_receipt: false,
                },
                now,
            )
            .unwrap();
        assert!(replies.iter().any(|effect| matches!(effect, Effect::AckPeer { id: ack_id, .. } if ack_id == id)));
        writer
            .dispatch(
                Event::PeerAck {
                    endpoint: endpoint.clone(),
                    device: device.clone(),
                    id: id.clone(),
                },
                now,
            )
            .unwrap();
    }
    let state = reader.project_state().unwrap();
    assert_eq!(state["entities"][&profile_id]["data"], data);
    assert_eq!(state["title"], "Owner board");
}

fn signed_change(
    document: &mut AutoCommit,
    signer: &Participant,
    device: &str,
    action: &str,
) -> (Vec<u8>, IncomingWorkspaceChangeAuthorization) {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};

    let mut metadata = json!({ "version": 1, "transactionId": action, "action": action,
        "personId": signer.identity.person_id, "deviceId": device });
    if let Some(grant) = &signer.grant {
        let value = serde_json::to_value(grant).unwrap();
        let canonical = meta_mesh_core::identity::canonicalize_json(&value).unwrap();
        metadata["authorityGrantHash"] = URL_SAFE_NO_PAD.encode(Sha256::digest(canonical)).into();
    }
    let hash = document
        .commit_with(CommitOptions::default().with_message(metadata.to_string()))
        .unwrap();
    let proof = IncomingWorkspaceChangeAuthorization {
        signed: signed(
            &signer.device_seed,
            json!({
                "kind": "workspace-changes", "version": 1, "workspaceId": "workspace",
                "personId": signer.identity.person_id, "deviceId": device, "hashes": [hash.to_string()]
            }),
            device,
            DEFAULT_SIGNATURE_DOMAIN,
        ),
        public_key: signer.identity.public_key.clone(),
        certificates: signer.identity.certificates.clone(),
        grant: signer.grant.clone(),
        automation_operation: None,
    };
    (
        document
            .get_change_by_hash(&hash)
            .unwrap()
            .raw_bytes()
            .to_vec(),
        proof,
    )
}

#[test]
fn existing_editor_change_is_committed_locally_and_delivered_after_restart() {
    let (writer, device) = identity(13, 14);
    let (reader, reader_device) = member(&writer, 15, 16, "visitor");
    let trusted = snapshot(&writer);
    let config = workspace_config(&writer, &device, false);
    let mut origin = WorkspaceEngine::new(
        TincanbanAuthority::default(),
        config.clone(),
        trusted.clone(),
        NOW_MS,
    )
    .unwrap();
    let mut document = AutoCommit::load(origin.admitted_document())
        .unwrap()
        .with_actor(ActorId::from(device.as_bytes()));
    document.put(ROOT, "id", "workspace").unwrap();
    document
        .put(ROOT, "ownerPersonId", writer.identity.person_id.as_str())
        .unwrap();
    document.put(ROOT, "title", "New board").unwrap();
    document.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let (genesis, proof) = signed_change(&mut document, &writer, &device, "createWorkspace");
    let mut sink = WorkspaceEngine::new(
        TincanbanAuthority::default(),
        workspace_config(&reader, &reader_device, false),
        trusted,
        NOW_MS,
    )
    .unwrap();
    let untouched = sink.checkpoint().unwrap();
    assert!(
        sink.commit_signed_change(genesis.clone(), proof.clone(), NOW_MS)
            .is_err()
    );
    assert_eq!(sink.checkpoint().unwrap(), untouched);
    origin.commit_signed_change(genesis, proof, NOW_MS).unwrap();

    document.put(ROOT, "title", "Renamed offline").unwrap();
    let (change, proof) = signed_change(&mut document, &writer, &device, "renameWorkspace");
    let mut invalid = proof.clone();
    invalid.signed.signature = "bad-signature".into();
    let unchanged = origin.checkpoint().unwrap();
    assert!(
        origin
            .commit_signed_change(change.clone(), invalid, NOW_MS)
            .is_err()
    );
    assert_eq!(origin.checkpoint().unwrap(), unchanged);
    origin.commit_signed_change(change, proof, NOW_MS).unwrap();
    assert_eq!(origin.project_state().unwrap()["title"], "Renamed offline");
    assert!(origin.dispatch(Event::Tick, NOW_MS).unwrap().is_empty());

    let mut restarted = WorkspaceEngine::restore(
        TincanbanAuthority::default(),
        config,
        &origin.checkpoint().unwrap(),
        NOW_MS,
    )
    .unwrap();
    restarted
        .dispatch(
            Event::PeerRoute {
                endpoint: "reader".into(),
                handshake: handshake(&reader, &reader_device, "reader", "tab"),
            },
            NOW_MS,
        )
        .unwrap();
    for now in [NOW_MS + 10_000, NOW_MS + 20_000] {
        let effects = restarted.dispatch(Event::Tick, now).unwrap();
        let [effect] = effects.try_into().expect("One pending frame per peer");
        let Effect::SendPeer {
            device: remote_device,
            endpoint,
            id,
            frame,
        } = effect
        else {
            panic!("Unexpected effect: {effect:?}");
        };
        sink.dispatch(
            Event::PeerFrame {
                endpoint: "writer".into(),
                handshake: handshake(&writer, &device, "writer", "tab"),
                id: id.clone(),
                frame,
                retain_departure_receipt: false,
            },
            now,
        )
        .unwrap();
        restarted
            .dispatch(
                Event::PeerAck {
                    endpoint,
                    device: remote_device,
                    id,
                },
                now,
            )
            .unwrap();
    }
    assert_eq!(sink.project_state().unwrap()["title"], "Renamed offline");
    assert!(
        restarted
            .dispatch(Event::Tick, NOW_MS + 60_000)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn workspace_rename_preserves_admitted_content_and_rejects_empty_titles() {
    let mut document = AutoCommit::new();
    document.put(ROOT, "id", "workspace").unwrap();
    document.put(ROOT, "title", "Original").unwrap();
    document.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let original = document.save();
    let authority = TincanbanAuthority::default();
    let actor = ActorId::from(b"device".as_slice());
    let command = |title: &str| TincanbanCommand::RenameWorkspace {
        title: title.into(),
    };

    assert!(
        authority
            .validate_and_encode_command(
                &original,
                &actor,
                &command("  "),
                CommitOptions::default(),
            )
            .is_err()
    );
    let change = authority
        .validate_and_encode_command(
            &original,
            &actor,
            &command(" Updated "),
            CommitOptions::default().with_time(0),
        )
        .unwrap();
    assert_eq!(change.actor_id(), &actor);
    document.apply_changes([change]).unwrap();
    let projection = authority.project_state(&document.save()).unwrap();
    assert_eq!(
        projection,
        serde_json::json!({"id":"workspace","title":"Updated","entities":{}})
    );
}

#[test]
fn keeper_item_command_uses_the_admitted_board_and_rejects_foreign_fields() {
    let mut document = AutoCommit::new();
    let entities = document.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let board = document
        .put_object(&entities, "board", ObjType::Map)
        .unwrap();
    document.put(&board, "kind", "board").unwrap();
    let column = document
        .put_object(&entities, "column", ObjType::Map)
        .unwrap();
    document.put(&column, "kind", "column").unwrap();
    let placement = document
        .put_object(&column, "placement", ObjType::Map)
        .unwrap();
    document.put(&placement, "parentId", "board").unwrap();
    let original = document.save();
    let authority = TincanbanAuthority::default();
    let actor = ActorId::from(b"keeper".as_slice());
    let command = |values| TincanbanCommand::CreateItem {
        item_id: "item".into(),
        column_id: "column".into(),
        title: "New item".into(),
        values,
        created_at_ms: 1000,
    };
    let invalid = serde_json::from_value(serde_json::json!({"foreign":"text"})).unwrap();
    assert!(
        authority
            .validate_and_encode_command(
                &original,
                &actor,
                &command(invalid),
                CommitOptions::default(),
            )
            .is_err()
    );
    let change = authority
        .validate_and_encode_command(
            &original,
            &actor,
            &command(Default::default()),
            CommitOptions::default().with_time(0),
        )
        .unwrap();
    document.apply_changes([change]).unwrap();
    let new = authority.project_state(&document.save()).unwrap();
    assert_eq!(new["entities"]["item"]["title"], "New item");
    assert_eq!(new["entities"]["item"]["placement"]["parentId"], "column");
}

#[test]
fn public_projection_exposes_only_visitor_fields_for_configured_boards() {
    let source = serde_json::json!({
        "id": "workspace",
        "title": "Private workspace name",
        "entities": {
            "board": {
                "kind": "board", "id": "board", "title": "Roadmap",
                "publicationOrigin": "https://rusty.example",
                "placement": {"parentId": null, "rank": "0/1"},
                "automation": {"credential": "private-token"},
                "cardPresentation": {"summaryFieldIds": ["field", "private-field"]}
            },
            "column": {
                "kind": "column", "id": "column", "title": "Todo",
                "placement": {"parentId": "board", "rank": "0/1"}
            },
            "field": {
                "kind": "field", "id": "field", "title": "Tag",
                "placement": {"parentId": "board", "rank": "0/1"},
                "valueType": "select", "required": false,
                "options": {
                    "yes": {"id": "yes", "title": "Yes", "rank": "0/1", "archivedAt": null},
                    "old": {"id": "old", "title": "Old", "rank": "1/1", "archivedAt": "yesterday"}
                }
            },
            "card": {
                "id": "card", "title": "First", "body": "Visible body",
                "placement": {"parentId": "column", "rank": "0/1"},
                "values": {"field": "yes", "private-field": "private-value"}
            },
            "nested": {
                "id": "nested", "title": "Nested", "body": "",
                "placement": {"parentId": "card", "rank": "0/1"},
                "values": {"field": "old"}
            },
            "archived": {
                "id": "archived", "title": "Archived", "body": "",
                "placement": {"parentId": "column", "rank": "1/1"},
                "lifecycle": "{\"state\":\"archived\",\"changedAt\":\"yesterday\"}"
            },
            "private": {"kind": "board", "id": "private", "title": "Private board"}
        }
    });
    let mut root = hydrate_fixture(&source);
    let mut document = AutoCommit::new();
    document
        .init_root_from_hydrate(root.as_map().unwrap())
        .unwrap();
    let projection = TincanbanAuthority::default()
        .public_projection(&document.save())
        .unwrap()
        .expect("configured board has a visitor projection");
    let board = &projection["board"];
    tincanban_authority::public_projection::validate_public_projection_for_board(board, "board")
        .unwrap();
    assert_eq!(board["board"]["title"], "Roadmap");
    assert_eq!(
        board["cards"][0]["values"],
        serde_json::json!({"field": "yes"})
    );
    assert_eq!(board["cards"][1]["parentId"], "card");
    assert_eq!(board["cards"][1]["values"], serde_json::json!({}));
    assert_eq!(
        board["board"]["presentation"]["cardPresentation"]["summaryFieldIds"],
        serde_json::json!(["field"])
    );
    assert!(projection.get("private").is_none());
    let json = projection.to_string();
    for secret in [
        "Private workspace name",
        "private-token",
        "private-value",
        "rusty.example",
        "Archived",
    ] {
        assert!(
            !json.contains(secret),
            "{secret} leaked into public projection"
        );
    }
}

fn hydrate_fixture(value: &serde_json::Value) -> automerge::hydrate::Value {
    use automerge::{ScalarValue, hydrate::Value};
    match value {
        serde_json::Value::Object(map) => Value::from(
            map.iter()
                .map(|(key, value)| (key.as_str(), hydrate_fixture(value)))
                .collect::<std::collections::HashMap<_, _>>(),
        ),
        serde_json::Value::Array(list) => {
            list.iter().map(hydrate_fixture).collect::<Vec<_>>().into()
        }
        serde_json::Value::String(text) => Value::from(text.as_str()),
        serde_json::Value::Bool(flag) => Value::scalar(*flag),
        serde_json::Value::Null => Value::scalar(ScalarValue::Null),
        serde_json::Value::Number(number) => Value::scalar(number.as_f64().unwrap()),
    }
}
