use std::{
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use automerge::{AutoCommit, ObjType, ROOT, transaction::Transactable};
use mesh_keeper::{GatewayAdapter, Keeper};
use meta_mesh_core::{DEFAULT_SIGNATURE_DOMAIN, IncomingWorkspaceChangeAuthorization};
use meta_mesh_native::{NativeNode, NativeNodeOptions, workspace::NativeWorkspaceRunner};
use meta_mesh_workspace::{
    Changes, Event,
    test_support::{handshake_at, identity, member, signed, snapshot, workspace_config},
};
use serde_json::json;
use tincanban_authority::{TincanbanAuthority, TincanbanCommand};

#[tokio::test]
async fn shared_keeper_imports_signed_history_without_overwriting_existing_state() {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let (owner, owner_device) = identity(13, 14);
    let (keeper_identity, keeper_device) = member(&owner, 15, 16, "visitor");
    let directory = tempfile::tempdir().unwrap();
    let checkpoint = directory.path().join("workspace");
    let node = Arc::new(
        NativeNode::start_workspace(NativeNodeOptions {
            relay_mode: iroh::RelayMode::Disabled,
            storage_path: Some(directory.path().join("blobs")),
            ..Default::default()
        })
        .await
        .unwrap(),
    );
    let open = || {
        NativeWorkspaceRunner::open(
            TincanbanAuthority::default,
            snapshot(&owner),
            workspace_config(&keeper_identity, &keeper_device, false),
            handshake_at(
                &keeper_identity,
                &keeper_device,
                &node.endpoint_id().to_string(),
                "keeper",
                now,
            ),
            node.clone(),
            None,
            &checkpoint,
            [15; 32],
        )
        .unwrap()
    };
    let signed_board = |title: &str| {
        let mut document = AutoCommit::new();
        document.put(ROOT, "id", "workspace").unwrap();
        document
            .put(ROOT, "ownerPersonId", owner.identity.person_id.as_str())
            .unwrap();
        document.put(ROOT, "title", title).unwrap();
        document.put_object(ROOT, "entities", ObjType::Map).unwrap();
        let hash = document.commit().unwrap();
        let proof = IncomingWorkspaceChangeAuthorization {
            signed: signed(
                &owner.device_seed,
                json!({
                    "kind": "workspace-changes", "version": 1, "workspaceId": "workspace",
                    "personId": owner.identity.person_id, "deviceId": owner_device, "hashes": [hash.to_string()]
                }),
                &owner_device,
                DEFAULT_SIGNATURE_DOMAIN,
            ),
            public_key: owner.identity.public_key.clone(),
            certificates: owner.identity.certificates.clone(),
            grant: None,
            automation_operation: None,
        };
        (document.save(), vec![proof])
    };
    let (board, proofs) = signed_board("Retained board");
    let runner = open();
    assert!(
        runner
            .import_signed_history(board.clone(), vec![])
            .await
            .is_err()
    );
    assert!(!checkpoint.exists());
    runner
        .import_signed_history(board.clone(), proofs.clone())
        .await
        .unwrap();
    let stored = std::fs::read(&checkpoint).unwrap();
    assert!(
        !stored
            .windows(b"Retained board".len())
            .any(|part| part == b"Retained board")
    );
    drop(runner);

    let restored = open();
    let result = restored.read_projection().await.unwrap();
    assert_eq!(result["title"], "Retained board");
    restored.import_signed_history(board, proofs).await.unwrap();
    let (replacement, replacement_proofs) = signed_board("Different board");
    assert!(
        restored
            .import_signed_history(replacement, replacement_proofs)
            .await
            .is_err()
    );
    assert_eq!(restored.read_projection().await.unwrap(), result);
    assert_eq!(std::fs::read(&checkpoint).unwrap(), stored);
}

#[tokio::test]
async fn shared_keeper_restores_admitted_tincanban_projection_after_restart() {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let (owner, owner_device) = identity(13, 14);
    let (keeper_identity, keeper_device) = member(&owner, 15, 16, "visitor");
    let directory = tempfile::tempdir().unwrap();
    let node = Arc::new(
        NativeNode::start_workspace(NativeNodeOptions {
            relay_mode: iroh::RelayMode::Disabled,
            storage_path: Some(directory.path().join("blobs")),
            ..Default::default()
        })
        .await
        .unwrap(),
    );

    let open = || {
        Keeper::new(
            NativeWorkspaceRunner::open(
                TincanbanAuthority::default,
                snapshot(&owner),
                workspace_config(&keeper_identity, &keeper_device, false),
                handshake_at(
                    &keeper_identity,
                    &keeper_device,
                    &node.endpoint_id().to_string(),
                    "keeper",
                    now,
                ),
                node.clone(),
                None,
                &directory.path().join("workspace"),
                [15; 32],
            )
            .unwrap(),
        )
    };

    let mut document = AutoCommit::new();
    document.put(ROOT, "id", "workspace").unwrap();
    document
        .put(ROOT, "ownerPersonId", owner.identity.person_id.as_str())
        .unwrap();
    document.put(ROOT, "title", "Keeper board").unwrap();
    document.put_object(ROOT, "entities", ObjType::Map).unwrap();
    let hash = document.commit().unwrap();
    let change = document.get_change_by_hash(&hash).unwrap();
    let proof = IncomingWorkspaceChangeAuthorization {
        signed: signed(
            &owner.device_seed,
            json!({
                "kind": "workspace-changes", "version": 1, "workspaceId": "workspace",
                "personId": owner.identity.person_id, "deviceId": owner_device, "hashes": [hash.to_string()]
            }),
            &owner_device,
            DEFAULT_SIGNATURE_DOMAIN,
        ),
        public_key: owner.identity.public_key.clone(),
        certificates: owner.identity.certificates.clone(),
        grant: None,
        automation_operation: None,
    };
    let frame = Changes {
        changes: vec![change.raw_bytes().to_vec()],
        proofs: vec![proof],
        ..Default::default()
    };
    let endpoint = iroh::SecretKey::from_bytes(&[17; 32]).public().to_string();
    let keeper = open();
    keeper
        .replica()
        .dispatch(Event::PeerFrame {
            endpoint: endpoint.clone(),
            handshake: handshake_at(&owner, &owner_device, &endpoint, "owner", now),
            id: frame.id().unwrap(),
            frame,
            retain_departure_receipt: false,
        })
        .await
        .unwrap();
    let projection = keeper
        .gateway(None)
        .unwrap()
        .read_projection()
        .await
        .unwrap();
    assert_eq!(projection["title"], "Keeper board");
    drop(keeper);

    let restored = open();
    let reader = restored.gateway(None).unwrap();
    assert_eq!(reader.read_projection().await.unwrap(), projection);
    assert!(
        reader
            .submit_scoped_command(&TincanbanCommand::RenameWorkspace {
                title: "Not authorized".into()
            })
            .await
            .is_err()
    );
    assert_eq!(reader.read_projection().await.unwrap(), projection);
}
