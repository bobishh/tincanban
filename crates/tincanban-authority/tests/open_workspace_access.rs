use std::collections::{HashMap, HashSet};

use automerge::{AutoCommit, ROOT, transaction::Transactable};
use checkpoint_policy::{
    DEFAULT_SIGNATURE_DOMAIN, DeviceCertificatePayload, WorkspaceAccessDecisionInput,
    WorkspaceAuthority, WorkspaceGrant, WorkspaceGrantPayload, WorkspaceOwnershipTransfer,
    WorkspaceOwnershipTransferPayload, WorkspaceRevocation, WorkspaceRevocationPayload,
    WorkspaceRole, WorkspaceWriteAuthorizationSnapshot, decide_open_workspace_access,
    decide_workspace_access, public_key_from_seed, public_key_id, sign_device_certificate,
    sign_json_envelope,
};
use serde_json::Value;

const BOARD: &str = "saved-board";
const NOW: i128 = 1000;
const CONTROL_TIME: &str = "1970-01-01T00:00:00.000Z";

struct Identity {
    seed: [u8; 32],
    device_seed: [u8; 32],
    device_id: String,
    authority: WorkspaceAuthority,
}

impl Identity {
    fn new(seed: u8) -> Self {
        let (seed, device_seed) = ([seed; 32], [seed + 1; 32]);
        let public_key = public_key_from_seed(&seed).unwrap();
        let person_id = public_key_id(&public_key).unwrap();
        let device_key = public_key_from_seed(&device_seed).unwrap();
        let device_id = public_key_id(&device_key).unwrap();
        let certificate = sign_device_certificate(
            &seed,
            DeviceCertificatePayload {
                kind: "device-certificate".into(),
                version: 1,
                person_id: person_id.clone(),
                device_id: device_id.clone(),
                device_public_key: device_key,
                issuer_certificate_hash: None,
                can_enroll_devices: true,
            },
            &person_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        Self {
            seed,
            device_seed,
            device_id,
            authority: WorkspaceAuthority {
                person_id,
                public_key,
                certificates: vec![certificate],
            },
        }
    }

    fn grant(&self, recipient: &Self, role: WorkspaceRole, id: &str, epoch: u64) -> WorkspaceGrant {
        let payload = WorkspaceGrantPayload {
            kind: "workspace-grant".into(),
            version: 1,
            grant_id: id.into(),
            workspace_id: BOARD.into(),
            person_id: recipient.authority.person_id.clone(),
            role,
            access_epoch: Some(epoch),
            automation: None,
        };
        let signed = sign_json_envelope(
            &self.seed,
            serde_json::to_value(&payload).unwrap(),
            &self.authority.person_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        WorkspaceGrant {
            payload,
            signer_key_id: signed.signer_key_id,
            signature: signed.signature,
        }
    }

    fn transfer(&self, next: &Self, head: &str) -> WorkspaceOwnershipTransfer {
        let payload = WorkspaceOwnershipTransferPayload {
            kind: "workspace-ownership-transfer".into(),
            version: 1,
            workspace_id: BOARD.into(),
            from_owner_person_id: self.authority.person_id.clone(),
            to_owner_person_id: next.authority.person_id.clone(),
            to_owner_public_key: next.authority.public_key.clone(),
            to_owner_certificates: next.authority.certificates.clone(),
            to_owner_grant: self.grant(next, WorkspaceRole::Owner, "handover", 2),
            former_owner_grant: self.grant(self, WorkspaceRole::Editor, "former-owner", 2),
            workspace_heads: vec![head.into()],
            epoch: 2,
            transferred_at: CONTROL_TIME.into(),
        };
        let signed = sign_json_envelope(
            &self.device_seed,
            serde_json::to_value(&payload).unwrap(),
            &self.device_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        WorkspaceOwnershipTransfer {
            payload,
            signer_key_id: signed.signer_key_id,
            signature: signed.signature,
        }
    }

    fn revoke(&self, editor: &Self, head: &str) -> WorkspaceRevocation {
        let payload = WorkspaceRevocationPayload {
            kind: "workspace-revocation".into(),
            version: 1,
            workspace_id: BOARD.into(),
            owner_person_id: self.authority.person_id.clone(),
            person_id: editor.authority.person_id.clone(),
            epoch: 2,
            workspace_heads: vec![head.into()],
            revoked_at: CONTROL_TIME.into(),
        };
        let signed = sign_json_envelope(
            &self.seed,
            serde_json::to_value(&payload).unwrap(),
            &self.authority.person_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        WorkspaceRevocation {
            payload,
            signer_key_id: signed.signer_key_id,
            signature: signed.signature,
        }
    }
}

type ControlGraph = HashMap<String, Vec<String>>;

struct View {
    bytes: Vec<u8>,
    control: ControlGraph,
}

impl View {
    fn capture(mut doc: AutoCommit) -> Self {
        // This fixture consists only of the three control points in the model.
        let control = doc
            .get_changes(&[])
            .iter()
            .map(|change| {
                (
                    change.hash().to_string(),
                    change.deps().iter().map(ToString::to_string).collect(),
                )
            })
            .collect();
        Self {
            bytes: doc.save(),
            control,
        }
    }
}

struct Fixture {
    views: HashMap<&'static str, View>,
    owner: WorkspaceAuthority,
    next_owner: WorkspaceAuthority,
    editor: Identity,
    grant: WorkspaceGrant,
    transfer: WorkspaceOwnershipTransfer,
    revocations: HashMap<&'static str, WorkspaceRevocation>,
}

impl Fixture {
    fn signed() -> Self {
        let owner = Identity::new(10);
        let next = Identity::new(20);
        let editor = Identity::new(30);
        let mut before = AutoCommit::new();
        before.put(ROOT, "phase", "before").unwrap();
        let before_head = before.commit().unwrap().to_string();
        let mut handover = before.fork();
        handover.put(ROOT, "phase", "handover").unwrap();
        let handover_head = handover.commit().unwrap().to_string();
        let mut branch = before.fork();
        branch.put(ROOT, "phase", "other branch").unwrap();
        let branch_head = branch.commit().unwrap().to_string();
        let mut merged = handover.fork();
        merged.merge(&mut branch).unwrap();

        let grant = owner.grant(&editor, WorkspaceRole::Editor, "editor", 1);
        let transfer = owner.transfer(&next, &handover_head);
        let revocations = HashMap::from([
            ("beforeHandover", owner.revoke(&editor, &before_head)),
            ("concurrent", owner.revoke(&editor, &branch_head)),
            ("currentOwner", next.revoke(&editor, &branch_head)),
        ]);
        Self {
            views: HashMap::from([
                ("before", View::capture(before)),
                ("handover", View::capture(handover)),
                ("branch", View::capture(branch)),
                ("merged", View::capture(merged)),
            ]),
            owner: owner.authority,
            next_owner: next.authority,
            editor,
            grant,
            transfer,
            revocations,
        }
    }

    fn decide(&self, state: &Value) -> Result<WorkspaceRole, String> {
        let handover = state["handover"].as_bool().expect("model handover flag");
        let view = &self.views[state["view"].as_str().expect("model document view")];
        let revocation = state["revocation"].as_str().expect("model revocation");
        let mut input = WorkspaceAccessDecisionInput {
            snapshot: WorkspaceWriteAuthorizationSnapshot {
                workspace_id: BOARD.into(),
                genesis_owner: self.owner.clone(),
                genesis_epoch: 1,
                expected_current_owner: if handover {
                    self.next_owner.clone()
                } else {
                    self.owner.clone()
                },
                document: view.bytes.clone(),
                ownership_transfers: handover
                    .then(|| self.transfer.clone())
                    .into_iter()
                    .collect(),
                succession_claims: vec![],
                revocations: match revocation {
                    "none" => vec![],
                    other => vec![self.revocations[other].clone()],
                },
                device_revocations: vec![],
                departures: vec![],
            },
            identity: self.editor.authority.clone(),
            device_id: self.editor.device_id.clone(),
            grant: Some(self.grant.clone()),
            departures: vec![],
            legacy_authority_evidence: vec![],
        };
        let required: HashSet<_> = input
            .snapshot
            .ownership_transfers
            .iter()
            .flat_map(|record| &record.payload.workspace_heads)
            .chain(
                input
                    .snapshot
                    .revocations
                    .iter()
                    .flat_map(|record| &record.payload.workspace_heads),
            )
            .collect();
        let control = view
            .control
            .iter()
            .filter(|(head, _)| required.contains(head))
            .map(|(head, deps)| {
                (
                    head.clone(),
                    deps.iter()
                        .filter(|dependency| required.contains(dependency))
                        .cloned()
                        .collect(),
                )
            })
            .collect();
        let full = decide_workspace_access(&input, NOW);
        input.snapshot.document.clear();
        let open = decide_open_workspace_access(&input, &control, NOW);
        assert_eq!(
            open, full,
            "open and serialized Rust decisions diverge for {state}"
        );
        open
    }
}

#[test]
#[ignore = "requires the fresh TLC graph generated by scripts/check-sdk-core.sh"]
fn signed_access_decisions_match_every_tla_decision() {
    let path = std::env::var("TINCANBAN_TLC_OPEN_ACCESS_GRAPH")
        .expect("run scripts/check-sdk-core.sh to generate the TLA+ graph");
    let graph: Value = serde_json::from_slice(&std::fs::read(path).expect("read TLC graph"))
        .expect("decode TLC graph");
    let states = graph["states"].as_object().expect("model states");
    let edges = graph["edges"].as_array().expect("model transitions");
    let fixture = Fixture::signed();
    let mut checked = 0;
    for edge in edges {
        if edge["action"] != "Decide" {
            continue;
        }
        let from = &states[edge["from"].as_str().expect("source state")];
        let to = &states[edge["to"].as_str().expect("target state")];
        let role = fixture.decide(from);
        match to["outcome"].as_str().expect("model access outcome") {
            "editor" => assert_eq!(role, Ok(WorkspaceRole::Editor), "{from}"),
            "visitor" => assert_eq!(role, Ok(WorkspaceRole::Visitor), "{from}"),
            "invalid" => assert!(role.is_err(), "{from}: {role:?}"),
            other => panic!("unexpected TLA+ outcome {other}: {to}"),
        }
        checked += 1;
    }
    assert!(checked > 0, "TLC graph has no Decide transitions");
    assert_eq!(
        checked,
        states
            .values()
            .filter(|state| state["outcome"] == "unchecked")
            .count()
    );
    println!("Checked {checked} TLA+ access decisions against both Rust policy paths");
}

#[test]
#[ignore = "requires the fresh AdmissionFrontier graph generated by scripts/check-sdk-core.sh"]
fn checkpoint_lifecycle_rechecks_signed_access_before_writes() {
    let path = std::env::var("TINCANBAN_TLC_ADMISSION_FRONTIER_GRAPH")
        .expect("generate the AdmissionFrontier graph");
    let graph: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let states = graph["states"].as_object().unwrap();
    let fixture = Fixture::signed();
    let decide = |state: &Value| {
        let revoked = state["authority"] == "revoked";
        fixture.decide(&serde_json::json!({ "handover": false, "view": "before",
            "revocation": if revoked { "beforeHandover" } else { "none" } }))
    };
    let mut observed = HashSet::new();
    for edge in graph["edges"].as_array().unwrap() {
        let from = &states[edge["from"].as_str().unwrap()];
        let to = &states[edge["to"].as_str().unwrap()];
        let action = edge["action"].as_str().unwrap();
        match action {
            "CheckRights" => {
                let role = decide(from).unwrap();
                assert_eq!(to["access"] == "verified", role == WorkspaceRole::Editor);
            }
            "Write" => {
                assert_eq!(decide(from), Ok(WorkspaceRole::Editor));
                assert_eq!(from["access"], "verified");
            }
            "Revoke" => {
                assert_eq!(decide(from), Ok(WorkspaceRole::Editor));
                assert_eq!(decide(to), Ok(WorkspaceRole::Visitor));
                assert_eq!(to["access"], "unchecked");
            }
            "Restart" | "Deploy" => {
                assert_eq!(to["checkpoint"], from["checkpoint"]);
                assert_eq!(decide(from), decide(to));
                assert_eq!(to["access"], "unchecked");
            }
            "Recover" => {
                assert_eq!(from["path"], "needsRecovery");
                assert_eq!(to["checkpoint"], "verified");
                assert_eq!(to["access"], "unchecked");
            }
            _ => continue,
        }
        observed.insert(action);
    }
    assert_eq!(observed, HashSet::from(["CheckRights", "Write", "Revoke", "Restart", "Deploy", "Recover"]));
}
