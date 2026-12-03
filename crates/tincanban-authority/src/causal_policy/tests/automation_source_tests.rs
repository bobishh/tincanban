use super::application_source_tests::{source_data, write_source};
use super::*;

struct SourceFixture {
    doc: AutoCommit,
    owner: WorkspaceAuthority,
    owner_seed: [u8; 32],
    owner_device: String,
    owner_certs: Vec<DeviceCertificate>,
    worker: WorkspaceAuthority,
    worker_seed: [u8; 32],
    worker_device: String,
    worker_certs: Vec<DeviceCertificate>,
    grant: WorkspaceGrant,
    owner_hashes: Vec<String>,
}

impl SourceFixture {
    fn new(version: u8) -> Self {
        let (owner, owner_seed, owner_device, owner_certs) = authority([211; 32], [212; 32]);
        let (worker, worker_seed, worker_device, worker_certs) = authority([213; 32], [214; 32]);
        let scope = automation_grant_scope(version);
        let payload = WorkspaceGrantPayload {
            kind: "workspace-grant".into(),
            version: 1,
            grant_id: format!("source-scope-{version}"),
            workspace_id: "workspace".into(),
            person_id: worker.person_id.clone(),
            role: WorkspaceRole::Automation,
            access_epoch: Some(1),
            automation: Some(scope),
        };
        let signed = sign_json_envelope(
            &[211; 32],
            serde_json::to_value(&payload).unwrap(),
            &owner.person_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        let grant = WorkspaceGrant {
            payload,
            signer_key_id: signed.signer_key_id,
            signature: signed.signature,
        };
        let mut doc = automation_board();
        let owner_hashes = doc
            .get_changes(&[])
            .iter()
            .map(|change| change.hash().to_string())
            .collect();
        Self {
            doc,
            owner,
            owner_seed,
            owner_device,
            owner_certs,
            worker,
            worker_seed,
            worker_device,
            worker_certs,
            grant,
            owner_hashes,
        }
    }

    fn card(&mut self, parent: &str) {
        let entities = self.doc.get(ROOT, "entities").unwrap().unwrap().1;
        let card = self
            .doc
            .put_object(&entities, "card", ObjType::Map)
            .unwrap();
        self.doc.put(&card, "id", "card").unwrap();
        self.doc.put(&card, "title", "Editable label").unwrap();
        self.doc.put(&card, "body", "Job details").unwrap();
        self.doc.put_object(&card, "values", ObjType::Map).unwrap();
        self.doc
            .put(&card, "archivedAt", ScalarValue::Null)
            .unwrap();
        let placement = self
            .doc
            .put_object(&card, "placement", ObjType::Map)
            .unwrap();
        self.doc.put(&placement, "parentId", parent).unwrap();
        self.doc.put(&placement, "rank", "0/1").unwrap();
    }

    fn source(&mut self, id: &str, refresh: bool) {
        let text = "Actual page-derived Engineer description";
        let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(text.as_bytes()));
        let mut data: serde_json::Value =
            serde_json::from_str(&source_data(text, &digest, id)).unwrap();
        if refresh {
            data["observation"]["phase"] = "refresh".into();
            data["observation"]["originalRecordId"] = "original".into();
        }
        write_source(&mut self.doc, id, &serde_json::to_string(&data).unwrap());
    }

    fn owner_commit(&mut self) {
        self.doc.commit_with(
            CommitOptions::default().with_message(
                serde_json::json!({
                    "kind": "workspace-change-metadata", "version": 1,
                    "personId": self.owner.person_id, "deviceId": self.owner_device,
                })
                .to_string(),
            ),
        );
        self.owner_hashes
            .push(self.doc.get_changes(&[]).last().unwrap().hash().to_string());
    }

    fn move_card(&mut self) {
        let entities = self.doc.get(ROOT, "entities").unwrap().unwrap().1;
        let card = self.doc.get(&entities, "card").unwrap().unwrap().1;
        let placement = self.doc.get(&card, "placement").unwrap().unwrap().1;
        self.doc.put(&placement, "parentId", "interview").unwrap();
    }

    fn input(mut self) -> (String, CausalAdmissionInput) {
        self.doc
            .commit_with(CommitOptions::default().with_message(change_metadata(
                &self.grant,
                &self.worker.person_id,
                &self.worker_device,
            )));
        let hash = self.doc.get_changes(&[]).last().unwrap().hash().to_string();
        let input = CausalAdmissionInput {
            records: vec![
                change_proof(
                    &self.owner,
                    &self.owner_seed,
                    &self.owner_device,
                    &self.owner_certs,
                    &self.owner_hashes,
                    None,
                ),
                change_proof(
                    &self.worker,
                    &self.worker_seed,
                    &self.worker_device,
                    &self.worker_certs,
                    &[hash.clone()],
                    Some(self.grant),
                ),
            ],
            snapshot: snapshot(self.owner, self.doc.save()),
            pending_change_bytes: vec![],
            now_ms: 0,
        };
        (hash, input)
    }

    fn evaluate(self) -> (String, CausalAdmissionPlan) {
        let (hash, input) = self.input();
        (hash, evaluate(input).unwrap())
    }
}

#[test]
fn authored_automation_admission_matches_full_policy_for_move_and_forbidden_root_change() {
    for forbidden_root in [false, true] {
        let mut fixture = SourceFixture::new(2);
        fixture.card("lead");
        fixture.owner_commit();
        let base = fixture.doc.save();
        fixture.move_card();
        if forbidden_root {
            fixture
                .doc
                .put(ROOT, "title", "Forbidden settings change")
                .unwrap();
        }
        let (hash, mut input) = fixture.input();
        let full = evaluate(input.clone()).unwrap();
        let full_admitted = full.decisions.iter().any(|decision| {
            decision.hash == hash
                && matches!(decision.status, CausalAdmissionStatus::Admitted { .. })
        });
        input.records.remove(0);
        let incremental = validate_authored_automation(&base, input);
        assert_eq!(incremental.is_ok(), full_admitted);
        assert_eq!(incremental.is_ok(), !forbidden_root);
    }
}

#[test]
fn received_automation_suffix_preserves_complete_base_and_matches_full_move_policy() {
    for forbidden_root in [false, true] {
        let mut fixture = SourceFixture::new(2);
        fixture.card("lead");
        fixture.owner_commit();
        let base_document = fixture.doc.save();
        fixture.move_card();
        if forbidden_root {
            fixture
                .doc
                .put(ROOT, "title", "Forbidden settings change")
                .unwrap();
        }
        let (_, input) = fixture.input();
        let mut base_input = input.clone();
        base_input.snapshot.document = base_document.clone();
        base_input.records.truncate(1);
        let base = evaluate(base_input).unwrap();
        let full = evaluate(input.clone()).unwrap();
        let extension = evaluate_received_extension(&base_document, base.decisions, input).unwrap();
        assert_eq!(extension.reused_changes, 2);
        assert_eq!(extension.evaluated_changes, 1);
        assert_eq!(extension.plan.decisions, full.decisions);
        assert_eq!(
            AutoCommit::load(&extension.plan.authorized_document)
                .unwrap()
                .get_heads(),
            AutoCommit::load(&full.authorized_document)
                .unwrap()
                .get_heads()
        );
        if forbidden_root {
            assert!(full.decisions.iter().any(|decision| matches!(
                decision.status,
                CausalAdmissionStatus::Quarantined { .. }
            )));
        } else {
            assert_eq!(extension.plan, full);
        }
    }
}

#[test]
fn received_linear_suffix_with_a_crafted_parent_conflict_requires_full_admission() {
    let mut fixture = SourceFixture::new(2);
    fixture.card("lead");
    fixture.owner_commit();
    fixture.move_card();
    let (_, base_input) = fixture.input();
    let base = evaluate(base_input.clone()).unwrap();
    assert!(
        base.decisions
            .iter()
            .all(|decision| matches!(decision.status, CausalAdmissionStatus::Admitted { .. }))
    );
    let base_document = base_input.snapshot.document.clone();
    let mut branch = AutoCommit::load(&base_document).unwrap().fork();
    let entities = branch.get(ROOT, "entities").unwrap().unwrap().1;
    let card = branch.get(entities, "card").unwrap().unwrap().1;
    let placement = branch.get(card, "placement").unwrap().unwrap().1;
    branch.put(placement, "parentId", "rejected").unwrap();
    let (owner, seed, device, certificates) = authority([211; 32], [212; 32]);
    branch.commit_with(
        CommitOptions::default().with_message(
            serde_json::json!({
                "version": 1, "personId": owner.person_id, "deviceId": device,
            })
            .to_string(),
        ),
    );
    let mut raw = AutoCommit::load(&base_document).unwrap();
    let mut crafted = branch.get_changes(&raw.get_heads()).remove(0).decode();
    crafted.hash = None;
    for operation in &mut crafted.operations {
        if matches!(&operation.key, automerge::legacy::Key::Map(key) if key == "parentId") {
            operation.pred = vec![].into();
        }
    }
    let crafted = Change::from(crafted);
    let hash = crafted.hash().to_string();
    raw.apply_changes(vec![crafted]).unwrap();
    assert!(projected_item_has_parent_conflict(&raw, "card"));
    let mut input = base_input;
    input.records.push(change_proof(
        &owner,
        &seed,
        &device,
        &certificates,
        &[hash],
        None,
    ));
    input.snapshot.document = raw.save();
    let full = evaluate(input.clone()).unwrap();
    assert!(
        full.decisions
            .iter()
            .any(|decision| !matches!(decision.status, CausalAdmissionStatus::Admitted { .. }))
    );
    let extension = evaluate_received_extension(&base_document, base.decisions, input);
    assert!(
        extension
            .unwrap_err()
            .starts_with("Causal admission extension is not applicable:")
    );
}

#[test]
fn authored_automation_admission_requires_all_heads_and_allows_redundant_actor_dependency() {
    for stale in [false, true] {
        let mut fixture = SourceFixture::new(2);
        fixture.card("lead");
        fixture.owner_commit();
        let owner_actor = fixture.doc.get_actor().clone();
        let worker_actor = automerge::ActorId::from([42u8].as_slice());
        let metadata = change_metadata(
            &fixture.grant,
            &fixture.worker.person_id,
            &fixture.worker_device,
        );
        fixture.doc.set_actor(worker_actor.clone());
        fixture.move_card();
        let earlier_worker_change = fixture
            .doc
            .commit_with(CommitOptions::default().with_message(metadata.clone()))
            .unwrap();

        fixture.doc.set_actor(owner_actor);
        fixture.doc.put(ROOT, "title", "Owner edit").unwrap();
        fixture.owner_commit();
        let owner_head = fixture.doc.get_heads()[0];
        let base = fixture.doc.save();
        let mut branch = if stale {
            fixture.doc.fork_at(&[earlier_worker_change]).unwrap()
        } else {
            fixture.doc.fork()
        };
        branch.set_actor(worker_actor);
        let entities = branch.get(ROOT, "entities").unwrap().unwrap().1;
        let card = branch.get(&entities, "card").unwrap().unwrap().1;
        let placement = branch.get(&card, "placement").unwrap().unwrap().1;
        branch.put(&placement, "parentId", "rejected").unwrap();
        let hash = branch
            .commit_with(CommitOptions::default().with_message(metadata))
            .unwrap();
        let change = branch.get_change_by_hash(&hash).unwrap();
        assert!(change.deps().contains(&earlier_worker_change));
        assert_eq!(change.deps().contains(&owner_head), !stale);
        fixture.doc.merge(&mut branch).unwrap();

        let input = CausalAdmissionInput {
            records: vec![change_proof(
                &fixture.worker,
                &fixture.worker_seed,
                &fixture.worker_device,
                &fixture.worker_certs,
                &[hash.to_string()],
                Some(fixture.grant),
            )],
            snapshot: snapshot(fixture.owner, fixture.doc.save()),
            pending_change_bytes: vec![],
            now_ms: 0,
        };
        let admission = validate_authored_automation(&base, input);
        if stale {
            assert_eq!(
                admission.unwrap_err(),
                "Authored Automation change must extend every admitted head"
            );
        } else {
            assert_eq!(admission.unwrap().hash, hash.to_string());
        }
    }
}

#[test]
fn authored_automation_admission_preserves_signed_source_scope_rules() {
    for version in [1, 2] {
        let mut fixture = SourceFixture::new(version);
        let base = fixture.doc.save();
        fixture.card("lead");
        fixture.source("original", false);
        let (hash, mut input) = fixture.input();
        let full = evaluate(input.clone()).unwrap();
        let full_admitted = full.decisions.iter().any(|decision| {
            decision.hash == hash
                && matches!(decision.status, CausalAdmissionStatus::Admitted { .. })
        });
        input.records.remove(0);
        let incremental = validate_authored_automation(&base, input);
        assert_eq!(incremental.is_ok(), full_admitted);
        assert_eq!(incremental.is_ok(), version == 2);
    }
}

fn assert_worker_admitted(fixture: SourceFixture, expected: bool) {
    let (hash, plan) = fixture.evaluate();
    assert_eq!(
        plan.decisions.iter().any(|decision| decision.hash == hash
            && matches!(
                decision.status,
                CausalAdmissionStatus::Admitted {
                    role: WorkspaceRole::Automation
                }
            )),
        expected,
        "{:#?}",
        plan.decisions
    );
}

#[test]
fn only_explicit_v2_grant_admits_atomic_card_and_original_source() {
    for version in [1, 2] {
        let mut fixture = SourceFixture::new(version);
        fixture.card("lead");
        fixture.source("original", false);
        assert_worker_admitted(fixture, version == 2);
    }
}

#[test]
fn signed_card_and_original_source_are_admitted_in_one_change() {
    let mut fixture = SourceFixture::new(2);
    fixture.card("lead");
    fixture.source("original", false);

    assert_worker_admitted(fixture, true);
}

#[test]
fn source_metadata_and_unchanged_documents_do_not_block_leaf_job_moves() {
    for child in [None, Some("document"), Some("job")] {
        let mut fixture = SourceFixture::new(1);
        fixture.card("other");
        fixture.source("original", false);
        if let Some(kind) = child {
            let entities = fixture.doc.get(ROOT, "entities").unwrap().unwrap().1;
            let node = fixture
                .doc
                .put_object(&entities, "child", ObjType::Map)
                .unwrap();
            fixture.doc.put(&node, "id", "child").unwrap();
            fixture.doc.put(&node, "kind", kind).unwrap();
            fixture
                .doc
                .put(&node, "title", "Retained application")
                .unwrap();
            if kind == "job" {
                fixture.doc.put(&node, "body", "Nested job").unwrap();
                fixture
                    .doc
                    .put_object(&node, "values", ObjType::Map)
                    .unwrap();
            }
            let placement = fixture
                .doc
                .put_object(&node, "placement", ObjType::Map)
                .unwrap();
            fixture.doc.put(&placement, "parentId", "card").unwrap();
        }
        fixture.owner_commit();
        fixture.move_card();
        assert_worker_admitted(fixture, child != Some("job"));
    }
}

#[test]
fn allowing_document_children_does_not_allow_worker_to_modify_the_document() {
    let mut fixture = SourceFixture::new(1);
    fixture.card("other");
    let entities = fixture.doc.get(ROOT, "entities").unwrap().unwrap().1;
    let note = fixture
        .doc
        .put_object(&entities, "note", ObjType::Map)
        .unwrap();
    fixture.doc.put(&note, "id", "note").unwrap();
    fixture.doc.put(&note, "kind", "document").unwrap();
    fixture
        .doc
        .put(&note, "title", "Application submitted")
        .unwrap();
    let placement = fixture
        .doc
        .put_object(&note, "placement", ObjType::Map)
        .unwrap();
    fixture.doc.put(&placement, "parentId", "card").unwrap();
    fixture.owner_commit();
    fixture.move_card();
    fixture
        .doc
        .put(&note, "title", "Unauthorized replacement")
        .unwrap();
    assert_worker_admitted(fixture, false);
}

#[test]
fn only_v2_can_append_refresh_on_existing_original_without_rewriting_card() {
    for version in [1, 2] {
        for moved in [false, true] {
            let mut fixture = SourceFixture::new(version);
            fixture.card("other");
            fixture.source("original", false);
            fixture.owner_commit();
            fixture.source("refresh", true);
            if moved {
                fixture.move_card();
            }
            assert_worker_admitted(fixture, version == 2);
        }
    }
}

#[test]
fn v2_source_permission_cannot_launder_originals_or_expand_board_effects() {
    for case in [
        "existing-original",
        "two-records",
        "outside-board",
        "root-write",
        "edit-original",
    ] {
        let mut fixture = SourceFixture::new(2);
        fixture.card(if case == "outside-board" {
            "foreign-column"
        } else {
            "lead"
        });
        if case == "existing-original" {
            fixture.owner_commit();
        }
        if case == "edit-original" {
            fixture.source("original", false);
            fixture.owner_commit();
            let entities = fixture.doc.get(ROOT, "entities").unwrap().unwrap().1;
            let source = fixture
                .doc
                .get(&entities, "application-source:original")
                .unwrap()
                .unwrap()
                .1;
            fixture.doc.put(&source, "title", "Replacement").unwrap();
        } else {
            fixture.source("original", false);
        }
        if case == "two-records" {
            fixture.source("extra", false);
        }
        if case == "root-write" {
            fixture
                .doc
                .put(ROOT, "title", "Unapproved workspace edit")
                .unwrap();
        }
        assert_worker_admitted(fixture, false);
    }
}

#[test]
fn source_scope_version_is_signed_and_unknown_versions_are_not_authority() {
    for version in [1, 2, 3] {
        let mut fixture = SourceFixture::new(version);
        let result = meta_mesh_core::verify_workspace_grant(
            &fixture.grant,
            "workspace",
            &fixture.worker.person_id,
            &meta_mesh_core::PublicIdentity {
                person_id: fixture.owner.person_id.clone(),
                public_key: fixture.owner.public_key.clone(),
                display_name: String::new(),
            },
            &fixture.owner.certificates,
        );
        assert_eq!(result.unwrap(), WorkspaceRole::Automation);
        fixture.card("lead");
        assert_worker_admitted(fixture, version <= 2);
    }
}
