use std::{
    collections::BTreeSet,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use automerge::{
    ActorId, AutoCommit, AutoSerde, ObjId, ObjType, ROOT, ReadDoc,
    transaction::{CommitOptions, Transactable},
};
use meta_mesh_core::{
    DEFAULT_SIGNATURE_DOMAIN, MeshHandshake, MeshPeerAdmission, VerifyWorkspaceMemberOptions,
    WorkspaceChangeAuthorizationPayload, WorkspaceWriteAuthorizationSnapshot,
    authorization_admission_bundle, authorization_records, causal_admission::CausalAdmissionStatus,
    merge_verified_peer_catalog, sign_json_envelope, validate_mesh_catalog,
    verify_workspace_member_bundle,
};
use meta_mesh_native::{
    FileScopeStore, NativeScopeCredential, NativeScopeHost, NativeScopeServiceHost,
    NativeScopeSnapshot,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tincanban_authority::{admit_tincanban_candidate, prepare_tincanban_write_authority};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TincanbanKeeperState {
    pub document: Vec<u8>,
    pub authorization: Value,
    #[serde(default = "empty_chat")]
    pub chat: Value,
    #[serde(default)]
    pub mesh: Option<Value>,
}

fn empty_chat() -> Value {
    json!({"version": 1, "messages": [], "profiles": [], "typing": []})
}

struct Inner {
    state: TincanbanKeeperState,
    file: FileScopeStore,
}

#[derive(Clone)]
pub struct TincanbanScopeStore {
    workspace_id: String,
    genesis_person_id: String,
    inner: Arc<Mutex<Inner>>,
}

impl TincanbanScopeStore {
    pub fn open(
        workspace_id: String,
        genesis_person_id: String,
        path: PathBuf,
        initial: TincanbanKeeperState,
    ) -> Result<Self, String> {
        let file = FileScopeStore::new(path);
        let state = match file.read()? {
            Some(bytes) => serde_json::from_slice::<TincanbanKeeperState>(&bytes)
                .map_err(|error| format!("Invalid keeper state: {error}"))?,
            None => initial,
        };
        let store = Self {
            workspace_id,
            genesis_person_id,
            inner: Arc::new(Mutex::new(Inner { state, file })),
        };
        {
            let guard = store
                .inner
                .lock()
                .map_err(|_| "Keeper state lock poisoned")?;
            store.authority_for(&guard.state)?;
            let mut current = AutoCommit::load(&guard.state.document)
                .map_err(|error| format!("Invalid keeper document: {error}"))?;
            let hashes = current
                .get_changes(&[])
                .iter()
                .map(|change| change.hash().to_string())
                .collect::<Vec<_>>();
            let (snapshot, _) = store.authority_for(&guard.state)?;
            let proof = authorization_admission_bundle(&guard.state.authorization)?;
            let admission = admit_tincanban_candidate(
                None,
                &guard.state.document,
                &hashes,
                Some(&proof),
                snapshot,
                now_ms()?,
            )?;
            if admission
                .decisions
                .iter()
                .any(|decision| !matches!(decision.status, CausalAdmissionStatus::Admitted { .. }))
            {
                return Err("Persisted keeper history contains unadmitted changes".into());
            }
            if guard.file.read()?.is_none() {
                write_state(&guard.file, &guard.state)?;
            }
        }
        Ok(store)
    }

    pub fn authority(&self) -> Result<WorkspaceWriteAuthorizationSnapshot, String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        self.authority_for(&guard.state)
            .map(|(snapshot, _)| snapshot)
    }

    pub fn authorized_peer_endpoints(&self) -> Result<Vec<String>, String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        let mesh = verified_mesh_for(self, &guard.state)?;
        Ok(mesh
            .get("peers")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|peer| peer.pointer("/advertisement/payload/endpoint"))
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect())
    }

    /// Author one Tincanban item with the keeper's own editor credential.
    /// Call while the service is stopped; the running process owns its in-memory state.
    pub fn create_item(
        &mut self,
        peer: &Value,
        device_seed: &[u8; 32],
        column_id: &str,
        title: &str,
        field_values: &serde_json::Map<String, Value>,
    ) -> Result<String, String> {
        let title = title.trim();
        if title.is_empty() || title.len() > 4096 {
            return Err("Item needs a title (up to 4096 bytes)".into());
        }
        let authority = self.authority()?;
        let member = verify_workspace_member_bundle(
            peer.clone(),
            VerifyWorkspaceMemberOptions {
                workspace_id: Some(self.workspace_id.clone()),
                owner_person_id: Some(authority.expected_current_owner.person_id.clone()),
                owner_public_key: Some(authority.expected_current_owner.public_key.clone()),
                owner_certificates: authority.expected_current_owner.certificates.clone(),
                owner_history: vec![authority.genesis_owner.clone()],
                ..Default::default()
            },
            now_ms()?,
        )?;
        if member.role != meta_mesh_core::WorkspaceRole::Editor {
            return Err("Keeper needs an editor grant to create items".into());
        }
        let state = self.snapshot()?;
        let mut document = AutoCommit::load(&state.document)
            .map_err(|error| format!("Invalid Tincanban document: {error}"))?;
        document.set_actor(ActorId::from(member.payload.device_id.as_bytes().to_vec()));
        let view =
            serde_json::to_value(AutoSerde::from(&document)).map_err(|error| error.to_string())?;
        let entities = view
            .get("entities")
            .and_then(Value::as_object)
            .ok_or("Invalid Tincanban entities")?;
        let column = entities
            .get(column_id)
            .filter(|entity| entity.get("kind").and_then(Value::as_str) == Some("column"))
            .ok_or("Configured column is missing")?;
        let board_id = column
            .pointer("/placement/parentId")
            .and_then(Value::as_str)
            .ok_or("Column board is missing")?;
        if !entities
            .get(board_id)
            .is_some_and(|board| board["kind"] == "board")
        {
            return Err("Column parent is not a board".into());
        }
        for (field_id, value) in field_values {
            if !value.is_string()
                || !entities.get(field_id).is_some_and(|field| {
                    field["kind"] == "field"
                        && field.pointer("/placement/parentId").and_then(Value::as_str)
                            == Some(board_id)
                })
            {
                return Err("Item text value is outside the configured board fields".into());
            }
        }
        let (_, entities_object) = document
            .get(ROOT, "entities")
            .map_err(|error| error.to_string())?
            .ok_or("Missing Tincanban entities")?;
        let id = format!("item-{:032x}", rand::random::<u128>());
        let now = time::OffsetDateTime::from_unix_timestamp_nanos(now_ms()? * 1_000_000)
            .map_err(|error| error.to_string())?
            .format(time::macros::format_description!(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
            ))
            .map_err(|error| error.to_string())?;
        let item = document
            .put_object(&entities_object, &id, ObjType::Map)
            .map_err(|error| error.to_string())?;
        put_text(&mut document, &item, "id", &id)?;
        put_text(&mut document, &item, "title", title)?;
        put_text(&mut document, &item, "body", "")?;
        document
            .put(&item, "archivedAt", automerge::ScalarValue::Null)
            .map_err(|error| error.to_string())?;
        put_text(&mut document, &item, "createdAt", &now)?;
        put_text(&mut document, &item, "updatedAt", &now)?;
        let placement = document
            .put_object(&item, "placement", ObjType::Map)
            .map_err(|error| error.to_string())?;
        put_text(&mut document, &placement, "parentId", column_id)?;
        put_text(
            &mut document,
            &placement,
            "rank",
            &format!("{}/1", now_ms()?),
        )?;
        let values = document
            .put_object(&item, "values", ObjType::Map)
            .map_err(|error| error.to_string())?;
        for (field_id, value) in field_values {
            put_text(
                &mut document,
                &values,
                field_id,
                value.as_str().ok_or("Expected text field value")?,
            )?;
        }
        let message = json!({"version":1,"transactionId":id,"action":"createItem","entityIds":[id],
            "personId":member.payload.person_id,"deviceId":member.payload.device_id})
        .to_string();
        let hash = document
            .commit_with(CommitOptions::default().with_message(message))
            .ok_or("Automerge produced no item change")?
            .to_string();
        let signed = sign_json_envelope(
            device_seed,
            serde_json::to_value(WorkspaceChangeAuthorizationPayload {
                kind: "workspace-changes".into(),
                version: 1,
                workspace_id: self.workspace_id.clone(),
                hashes: vec![hash.clone()],
                person_id: member.payload.person_id.clone(),
                device_id: member.payload.device_id.clone(),
            })
            .map_err(|error| error.to_string())?,
            &member.payload.device_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )?;
        let mut proof = state
            .authorization
            .ok_or("Missing Tincanban write authorization")?;
        proof.get_mut("records").and_then(Value::as_array_mut)
            .ok_or("Missing Tincanban write authorizations")?
            .push(json!({"signed":signed,"publicKey":member.public_key,"certificates":member.certificates,
                "grant":member.grant,"ownerPublicKey":member.owner_public_key,
                "ownerCertificates":member.owner_certificates}));
        self.persist_document(&document.save(), Some(&proof), &[hash])?;
        Ok(id)
    }

    fn authority_for(
        &self,
        state: &TincanbanKeeperState,
    ) -> Result<(WorkspaceWriteAuthorizationSnapshot, Value), String> {
        let evidence = state
            .authorization
            .get("authority")
            .ok_or("Missing keeper authority")?;
        let records = state
            .authorization
            .get("records")
            .and_then(Value::as_array)
            .ok_or("Missing keeper write authorizations")?;
        let (snapshot, merged) = prepare_tincanban_write_authority(
            &state.document,
            evidence,
            None,
            records,
            &self.genesis_person_id,
            now_ms()?,
        )?;
        if snapshot.workspace_id != self.workspace_id {
            return Err("Keeper workspace does not match document".into());
        }
        Ok((snapshot, merged))
    }

    fn save(&self, guard: &mut Inner, next: TincanbanKeeperState) -> Result<(), String> {
        write_state(&guard.file, &next)?;
        guard.state = next;
        Ok(())
    }
}

fn put_text(
    document: &mut AutoCommit,
    object: &ObjId,
    key: &str,
    text: &str,
) -> Result<(), String> {
    let value = document
        .put_object(object, key, ObjType::Text)
        .map_err(|error| error.to_string())?;
    document
        .splice_text(&value, 0, 0, text)
        .map_err(|error| error.to_string())
}

fn verified_mesh_for(
    store: &TincanbanScopeStore,
    state: &TincanbanKeeperState,
) -> Result<Value, String> {
    let (authority, _) = store.authority_for(state)?;
    let existing = state
        .mesh
        .as_ref()
        .and_then(|mesh| mesh.get("peers"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let peers = merge_verified_peer_catalog(existing, &[], &authority, now_ms()?)?;
    Ok(json!({"version": 1, "peers": peers, "revocations": []}))
}

impl NativeScopeHost for TincanbanScopeStore {
    fn snapshot(&mut self) -> Result<NativeScopeSnapshot, String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        Ok(NativeScopeSnapshot {
            document: guard.state.document.clone(),
            authorization: Some(guard.state.authorization.clone()),
            chat: Some(guard.state.chat.clone()),
            mesh: Some(verified_mesh_for(self, &guard.state)?),
        })
    }

    fn persist_document(
        &mut self,
        candidate: &[u8],
        proof: Option<&Value>,
        accepted_hashes: &[String],
    ) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        let proof = proof.ok_or("Missing incoming Tincanban authority")?;
        let incoming = proof
            .get("authority")
            .ok_or("Missing incoming Tincanban authority")?;
        let incoming_records = authorization_records(proof)?;
        let known = guard.state.authorization.get("authority");
        let (snapshot, merged) = prepare_tincanban_write_authority(
            candidate,
            incoming,
            known,
            &incoming_records,
            &self.genesis_person_id,
            now_ms()?,
        )?;
        let retained_records = guard
            .state
            .authorization
            .get("records")
            .and_then(Value::as_array);
        let admission_bundle =
            candidate_admission_bundle(retained_records, &incoming_records, &merged)?;
        let verified = admit_tincanban_candidate(
            Some(&guard.state.document),
            candidate,
            accepted_hashes,
            Some(&admission_bundle),
            snapshot,
            now_ms()?,
        )?;
        // A successful receive acknowledges every incoming change in this batch.
        let admitted = verified
            .decisions
            .iter()
            .filter(|decision| matches!(decision.status, CausalAdmissionStatus::Admitted { .. }))
            .map(|decision| decision.hash.as_str())
            .collect::<BTreeSet<_>>();
        if accepted_hashes
            .iter()
            .any(|hash| !admitted.contains(hash.as_str()))
        {
            return Err("Incoming keeper document contains unadmitted changes".into());
        }
        let records = merge_records(retained_records, &verified.verified_authorizations);
        let mut next = guard.state.clone();
        next.document = verified.authorized_document;
        next.authorization = json!({"version": 1, "records": records, "authority": merged});
        self.save(&mut guard, next)
    }

    fn merge_authorization(&mut self, incoming: &Value) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        let incoming_evidence = incoming
            .get("authority")
            .ok_or("Missing Tincanban authority")?;
        let incoming_records = authorization_records(incoming)?;
        let (snapshot, merged) = prepare_tincanban_write_authority(
            &guard.state.document,
            incoming_evidence,
            guard.state.authorization.get("authority"),
            &incoming_records,
            &self.genesis_person_id,
            now_ms()?,
        )?;
        let retained_records = guard
            .state
            .authorization
            .get("records")
            .and_then(Value::as_array);
        let admission_bundle =
            candidate_admission_bundle(retained_records, &incoming_records, &merged)?;
        let verified = admit_tincanban_candidate(
            Some(&guard.state.document),
            &guard.state.document,
            &[],
            Some(&admission_bundle),
            snapshot,
            now_ms()?,
        )?;
        let records = merge_records(retained_records, &verified.verified_authorizations);
        let mut next = guard.state.clone();
        next.document = verified.authorized_document;
        next.authorization = json!({"version": 1, "records": records, "authority": merged});
        self.save(&mut guard, next)
    }

    fn merge_chat(&mut self, incoming: &Value) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        let mut next = guard.state.clone();
        next.chat = merge_chat(&next.chat, incoming)?;
        self.save(&mut guard, next)
    }

    fn merge_mesh(&mut self, incoming: &Value) -> Result<(), String> {
        let catalog = validate_mesh_catalog(incoming.clone())?;
        if !catalog.device_revocations.is_empty()
            || !catalog.departures.is_empty()
            || !catalog.revocations.is_empty()
            || catalog
                .ownership_transfers
                .as_ref()
                .is_some_and(|records| !records.is_empty())
            || catalog.succession_policy.is_some()
            || catalog
                .succession_votes
                .as_ref()
                .is_some_and(|records| !records.is_empty())
            || catalog
                .succession_claims
                .as_ref()
                .is_some_and(|records| !records.is_empty())
        {
            return Err("Keeper cannot apply mesh authority changes yet".into());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Keeper state lock poisoned")?;
        let (authority, _) = self.authority_for(&guard.state)?;
        let existing = guard
            .state
            .mesh
            .as_ref()
            .and_then(|mesh| mesh.get("peers"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let peers = merge_verified_peer_catalog(existing, &catalog.peers, &authority, now_ms()?)?;
        let mut next = guard.state.clone();
        next.mesh = Some(json!({"version": 1, "peers": peers, "revocations": []}));
        self.save(&mut guard, next)
    }

    fn merge_durable_batch(&mut self, _: &[u8]) -> Result<(), String> {
        Err("Tincanban keeper does not accept workspace-set imports".into())
    }

    fn merge_owner_offer(&mut self, _: &[u8]) -> Result<(), String> {
        Err("Tincanban keeper does not accept owner workspace offers".into())
    }

    fn receive_gossip(&mut self, _: &[u8]) -> Result<(), String> {
        // Gossip is a wake-up hint; periodic anti-entropy owns document delivery.
        Ok(())
    }
}

pub struct TincanbanKeeperHost {
    pub workspace_id: String,
    pub secret: String,
    pub local_device_id: String,
    pub local_handshake: MeshHandshake,
    pub store: TincanbanScopeStore,
}

impl TincanbanKeeperHost {
    fn handshake_with_causal_admission(&self) -> Result<Value, String> {
        let mut handshake = self.local_handshake.clone();
        if !handshake
            .capabilities
            .iter()
            .any(|value| value == "causal-write-admission-v1")
        {
            handshake
                .capabilities
                .push("causal-write-admission-v1".into());
        }
        serde_json::to_value(handshake).map_err(|error| error.to_string())
    }
}

impl NativeScopeServiceHost for TincanbanKeeperHost {
    type ScopeHost = TincanbanScopeStore;

    fn local_device_id(&self) -> &str {
        &self.local_device_id
    }

    fn credential(&mut self, secret: &str) -> Result<Option<NativeScopeCredential>, String> {
        Ok((secret == self.secret).then(|| NativeScopeCredential {
            workspace_id: self.workspace_id.clone(),
            secret: self.secret.clone(),
        }))
    }

    fn prepare_handshake(
        &mut self,
        workspace_id: &str,
        _: &MeshHandshake,
    ) -> Result<(WorkspaceWriteAuthorizationSnapshot, Value), String> {
        if workspace_id != self.workspace_id {
            return Err("Wrong keeper workspace".into());
        }
        Ok((
            self.store.authority()?,
            self.handshake_with_causal_admission()?,
        ))
    }

    fn authority(
        &mut self,
        workspace_id: &str,
    ) -> Result<WorkspaceWriteAuthorizationSnapshot, String> {
        if workspace_id != self.workspace_id {
            return Err("Wrong keeper workspace".into());
        }
        self.store.authority()
    }

    fn outgoing_handshake(&mut self, workspace_id: &str) -> Result<Value, String> {
        if workspace_id != self.workspace_id {
            return Err("Wrong keeper workspace".into());
        }
        self.handshake_with_causal_admission()
    }

    fn open_scope(&mut self, peer: &MeshPeerAdmission) -> Result<Self::ScopeHost, String> {
        if peer.workspace_id != self.workspace_id {
            return Err("Wrong keeper workspace".into());
        }
        Ok(self.store.clone())
    }
}

fn write_state(file: &FileScopeStore, state: &TincanbanKeeperState) -> Result<(), String> {
    let bytes = serde_json::to_vec(state).map_err(|error| error.to_string())?;
    file.write_validated(&bytes, None, |_, _| Ok(()))
}

fn candidate_admission_bundle(
    retained: Option<&Vec<Value>>,
    incoming: &[Value],
    authority: &Value,
) -> Result<Value, String> {
    authorization_admission_bundle(&json!({
        "version": 1,
        "records": merge_records(retained, incoming),
        "authority": authority,
    }))
}

fn merge_records(existing: Option<&Vec<Value>>, incoming: &[Value]) -> Vec<Value> {
    let mut seen = BTreeSet::new();
    existing
        .into_iter()
        .flatten()
        .chain(incoming)
        .filter(|record| seen.insert(record.to_string()))
        .cloned()
        .collect()
}

fn merge_chat(current: &Value, incoming: &Value) -> Result<Value, String> {
    if incoming.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("Invalid chat batch".into());
    }
    if serde_json::to_vec(incoming)
        .map_err(|error| error.to_string())?
        .len()
        > 8 * 1024 * 1024
    {
        return Err("Invalid chat batch".into());
    }
    if incoming
        .get("typing")
        .is_some_and(|value| value.as_array().is_none_or(|items| items.len() > 512))
    {
        return Err("Invalid chat batch".into());
    }
    let mut result = serde_json::Map::new();
    for (field, limit) in [("messages", 20_000), ("profiles", 2_000)] {
        let old = current
            .get(field)
            .and_then(Value::as_array)
            .ok_or("Invalid stored chat")?;
        let new = incoming
            .get(field)
            .and_then(Value::as_array)
            .ok_or("Invalid chat batch")?;
        if new.len() > if field == "messages" { 2_000 } else { 512 } {
            return Err("Invalid chat batch".into());
        }
        let mut seen = BTreeSet::new();
        let values = old
            .iter()
            .chain(new)
            .filter(|record| {
                record
                    .pointer("/signed/signature")
                    .and_then(Value::as_str)
                    .is_some_and(|signature| !signature.is_empty())
            })
            .filter(|record| seen.insert(record.pointer("/signed/signature").unwrap().to_string()))
            .take(limit + 1)
            .cloned()
            .collect::<Vec<_>>();
        if values.len() > limit {
            return Err("Keeper chat storage limit exceeded".into());
        }
        result.insert(field.into(), Value::Array(values));
    }
    result.insert("version".into(), json!(1));
    result.insert("typing".into(), json!([]));
    Ok(Value::Object(result))
}

pub fn now_ms() -> Result<i128, String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as i128)
}

#[cfg(test)]
mod tests {
    use super::*;
    use automerge::{ROOT, transaction::Transactable};
    use meta_mesh_core::{
        DEFAULT_SIGNATURE_DOMAIN, DeviceCertificatePayload, WorkspaceAuthority,
        WorkspaceChangeAuthorizationPayload, public_key_from_seed, public_key_id,
        sign_device_certificate, sign_json_envelope,
    };

    #[test]
    fn signed_document_survives_restart_but_unsigned_change_never_replaces_it() {
        let public_key = public_key_from_seed(&[1; 32]).unwrap();
        let person_id = public_key_id(&public_key).unwrap();
        let device_public_key = public_key_from_seed(&[2; 32]).unwrap();
        let device_id = public_key_id(&device_public_key).unwrap();
        let certificate = sign_device_certificate(
            &[1; 32],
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
        let owner = WorkspaceAuthority {
            person_id: person_id.clone(),
            public_key: public_key.clone(),
            certificates: vec![certificate.clone()],
        };
        let evidence = json!({
            "genesisOwner": owner, "genesisEpoch": 1,
            "currentOwner": owner, "currentEpoch": 1,
            "ownershipTransfers": [], "successionClaims": [],
            "revocations": [], "deviceRevocations": [], "departures": [],
        });
        let proof_for = |hashes: Vec<String>| {
            let signed = sign_json_envelope(
                &[2; 32],
                json!(WorkspaceChangeAuthorizationPayload {
                    kind: "workspace-changes".into(),
                    version: 1,
                    workspace_id: "board".into(),
                    hashes,
                    person_id: person_id.clone(),
                    device_id: device_id.clone(),
                }),
                &device_id,
                DEFAULT_SIGNATURE_DOMAIN,
            )
            .unwrap();
            json!({"version": 1, "records": [{
                "signed": signed, "publicKey": public_key, "certificates": [certificate]
            }], "authority": evidence})
        };
        let mut document = AutoCommit::new();
        document.put(ROOT, "id", "board").unwrap();
        document
            .put(ROOT, "ownerPersonId", person_id.clone())
            .unwrap();
        document.put(ROOT, "title", "Original").unwrap();
        document
            .put_object(ROOT, "entities", automerge::ObjType::Map)
            .unwrap();
        let baseline = document.save();
        let initial_hashes = document
            .get_changes(&[])
            .iter()
            .map(|change| change.hash().to_string())
            .collect();
        let initial = TincanbanKeeperState {
            document: baseline.clone(),
            authorization: proof_for(initial_hashes),
            chat: empty_chat(),
            mesh: None,
        };
        let path = std::env::temp_dir().join(format!(
            "tincanban-keeper-{}-{}.json",
            std::process::id(),
            now_ms().unwrap()
        ));
        let mut store = TincanbanScopeStore::open(
            "board".into(),
            person_id.clone(),
            path.clone(),
            initial.clone(),
        )
        .unwrap();
        document.put(ROOT, "title", "Updated").unwrap();
        let candidate = document.save();
        let new_hash = document.get_heads()[0].to_string();
        assert!(
            store
                .persist_document(
                    &candidate,
                    Some(&json!({
                        "version": 1, "records": [], "authority": evidence,
                    })),
                    &[new_hash.clone()]
                )
                .is_err()
        );
        assert_eq!(store.snapshot().unwrap().document, baseline);
        store
            .persist_document(
                &candidate,
                Some(&proof_for(vec![new_hash])),
                &[document.get_heads()[0].to_string()],
            )
            .unwrap();
        assert!(
            store
                .persist_document(&baseline, Some(&initial.authorization), &[])
                .is_err()
        );
        assert_eq!(store.snapshot().unwrap().document, candidate);
        store
            .merge_authorization(&json!({"version": 1, "records": [], "authority": evidence}))
            .unwrap();
        assert_eq!(store.snapshot().unwrap().document, candidate);
        let issued_at = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap();
        let advertisement = sign_json_envelope(
            &[2; 32],
            json!({"kind":"peer-advertisement","version":1,"workspaceId":"board",
                "personId":person_id,"deviceId":device_id,"instanceId":"test",
                "endpoint":"signed-route","issuedAt":issued_at,"routeSequence":1}),
            &device_id,
            DEFAULT_SIGNATURE_DOMAIN,
        )
        .unwrap();
        let peer = json!({"advertisement":advertisement,"publicKey":public_key,
            "certificates":[certificate]});
        store.merge_mesh(&json!({"version":1,"peers":[peer, {"advertisement":{"payload":{"endpoint":"fake"}}}],
            "revocations":[]})).unwrap();
        assert_eq!(
            store.authorized_peer_endpoints().unwrap(),
            vec!["signed-route"]
        );
        assert!(
            store
                .merge_mesh(&json!({"version":1,"peers":[],"revocations":[{}]}))
                .is_err()
        );
        let mut reopened =
            TincanbanScopeStore::open("board".into(), person_id, path.clone(), initial).unwrap();
        assert_eq!(reopened.snapshot().unwrap().document, candidate);
        assert_eq!(
            reopened.authorized_peer_endpoints().unwrap(),
            vec!["signed-route"]
        );
        std::fs::remove_file(path).unwrap();
    }
}
