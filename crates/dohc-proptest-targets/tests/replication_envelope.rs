use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use dohc_engine_domain::{MAX_SECRET_FILE_BYTES, SECRET_IV_BYTES, SECRET_TAG_BYTES};
use dohc_engine_storage::{EngineStore, NoFaults, StorageError, TxnOutcome};
use dohc_engine_sync::{
    ApplyDisposition, ApplyOutcome, MAX_PAYLOAD_JSON_BYTES, MAX_WIRE_INTEGER, ReplicationEnvelope,
    SyncError, apply_envelope_with, apply_secret_envelope,
};
use dohc_engine_testkit::{ScratchDir, open_store};
use proptest::prelude::*;

/// Whether `envelope`'s scalar fields satisfy `ReplicationEnvelope::validate`
/// -- reimplemented ONLY for the parts of `validate` that are public
/// knowledge from its doc comment (bounded/non-empty identifiers, seq range,
/// payload byte cap), so the property test can assert the real
/// `apply_envelope_with` agrees, without depending on the crate-private
/// method itself.
fn looks_structurally_valid(envelope: &ReplicationEnvelope) -> bool {
    fn bounded(value: &str) -> bool {
        !value.is_empty() && value.len() <= 512 && !value.bytes().any(|b| b.is_ascii_control())
    }
    bounded(&envelope.workspace_id)
        && bounded(&envelope.origin_id)
        && !envelope.op_kind.is_empty()
        && envelope.op_kind.len() <= 128
        && (0..=MAX_WIRE_INTEGER).contains(&envelope.origin_seq)
        && envelope
            .relay_seq
            .is_none_or(|value| (0..=MAX_WIRE_INTEGER).contains(&value))
        && serde_json::to_vec(&envelope.payload)
            .map(|bytes| bytes.len() <= MAX_PAYLOAD_JSON_BYTES)
            .unwrap_or(false)
}

fn arbitrary_string() -> impl Strategy<Value = String> {
    let control_byte_strings = "[\\x00-\\x1f]{0,16}";
    prop_oneof![
        "[a-zA-Z0-9_-]{0,64}",
        control_byte_strings,
        // Keep long Unicode inputs alongside the exact byte limits tested below.
        prop::collection::vec(any::<char>(), 500..520)
            .prop_map(|chars| chars.into_iter().collect()),
        Just(String::new()),
    ]
}

fn arbitrary_envelope() -> impl Strategy<Value = ReplicationEnvelope> {
    (
        arbitrary_string(),
        arbitrary_string(),
        prop_oneof![Just(0i64), 1i64..=MAX_WIRE_INTEGER, any::<i64>()],
        prop::option::of(any::<i64>()),
        arbitrary_string(),
        prop_oneof![
            Just(serde_json::Value::Null),
            any::<i64>().prop_map(|value| serde_json::json!(value)),
            "[a-zA-Z0-9]{0,256}".prop_map(|value| serde_json::json!(value)),
        ],
        any::<i64>(),
    )
        .prop_map(
            |(workspace_id, origin_id, origin_seq, relay_seq, op_kind, payload, recorded_at_ms)| {
                ReplicationEnvelope {
                    settlement_admission: None,
                    admitted_author_snapshot: None,
                    workspace_id,
                    origin_id,
                    origin_seq,
                    relay_seq,
                    op_kind,
                    payload,
                    recorded_at_ms,
                }
            },
        )
}

fn valid_envelope(payload: serde_json::Value) -> ReplicationEnvelope {
    ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: "ws".to_owned(),
        origin_id: "peer-a".to_owned(),
        origin_seq: 0,
        relay_seq: None,
        op_kind: "fuzz.seed".to_owned(),
        payload,
        recorded_at_ms: 1_000,
    }
}

const CIPHERTEXT: &[u8] = b"ciphertext";
const IV: [u8; SECRET_IV_BYTES] = [1; SECRET_IV_BYTES];
const TAG: [u8; SECRET_TAG_BYTES] = [2; SECRET_TAG_BYTES];

fn secret_fixture() -> (ScratchDir, EngineStore, ReplicationEnvelope) {
    let (scratch, _, mut engine) = open_store();
    let seeded = engine
        .write_with(&NoFaults, |tx| -> Result<(), StorageError> {
            tx.execute(
                "INSERT INTO versioned_workspaces (workspace_id, main_version_id) VALUES ('ws','v1')",
                [],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) VALUES ('ws','v1','main','Main',1)",
                [],
            )
            .map_err(StorageError::persist_public)?;
            Ok(())
        })
        .expect("seed target version");
    assert_eq!(seeded, TxnOutcome::Committed(()));
    let sha = engine
        .put_binary_blob(CIPHERTEXT)
        .expect("hydrate ciphertext");
    let mut envelope = valid_envelope(serde_json::json!({
        "versionId": "v1",
        "path": "app/.env",
        "metadata": { "origin": "sync" },
        "ivBase64": STANDARD.encode(IV),
        "authTagBase64": STANDARD.encode(TAG),
        "ciphertextSha256": sha,
        "byteLength": CIPHERTEXT.len(),
    }));
    envelope.op_kind = "secret.file.put".to_owned();
    (scratch, engine, envelope)
}

fn assert_secret_applies(engine: &mut EngineStore, envelope: &ReplicationEnvelope) {
    let outcome = apply_secret_envelope(engine, envelope, &NoFaults).expect("valid secret put");
    assert_eq!(outcome, ApplyOutcome::new(ApplyDisposition::Applied(())));
    let tip: (String, String, String, i64) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT iv_base64,auth_tag_base64,ciphertext_base64,byte_length FROM secret_files \
                 WHERE workspace_id='ws' AND version_id='v1' AND path='app/.env'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
        })
        .expect("read applied tip");
    assert_eq!(tip.0, envelope.payload["ivBase64"].as_str().unwrap());
    assert_eq!(tip.1, envelope.payload["authTagBase64"].as_str().unwrap());
    assert_eq!(tip.2, STANDARD.encode(CIPHERTEXT));
    assert_eq!(tip.3, CIPHERTEXT.len() as i64);
    assert_eq!(
        apply_secret_envelope(engine, envelope, &NoFaults)
            .unwrap()
            .primary,
        ApplyDisposition::Skipped,
        "redelivery must preserve the applied tip"
    );
}

#[derive(Clone, Copy, Debug)]
enum SecretMutation {
    IvEncoding,
    IvLength,
    TagEncoding,
    TagLength,
    MissingHash,
    BlobIntegrity,
    DeclaredLength,
    NegativeLength,
    OversizedLength,
}

const SECRET_MUTATIONS: [SecretMutation; 9] = [
    SecretMutation::IvEncoding,
    SecretMutation::IvLength,
    SecretMutation::TagEncoding,
    SecretMutation::TagLength,
    SecretMutation::MissingHash,
    SecretMutation::BlobIntegrity,
    SecretMutation::DeclaredLength,
    SecretMutation::NegativeLength,
    SecretMutation::OversizedLength,
];

fn assert_secret_mutation_refused(mutation: SecretMutation) {
    let (_scratch, mut engine, mut envelope) = secret_fixture();
    let expected_reason = match mutation {
        SecretMutation::IvEncoding => {
            envelope.payload["ivBase64"] = serde_json::json!("!");
            Some("secret iv is invalid")
        }
        SecretMutation::IvLength => {
            envelope.payload["ivBase64"] = serde_json::json!(STANDARD.encode(&IV[..IV.len() - 1]));
            Some("secret ciphertext metadata is invalid")
        }
        SecretMutation::TagEncoding => {
            envelope.payload["authTagBase64"] = serde_json::json!("!");
            Some("secret auth tag is invalid")
        }
        SecretMutation::TagLength => {
            envelope.payload["authTagBase64"] =
                serde_json::json!(STANDARD.encode(&TAG[..TAG.len() - 1]));
            Some("secret ciphertext metadata is invalid")
        }
        SecretMutation::MissingHash => {
            let mut sha = envelope.payload["ciphertextSha256"]
                .as_str()
                .unwrap()
                .to_owned();
            sha.replace_range(..1, if sha.starts_with('0') { "1" } else { "0" });
            envelope.payload["ciphertextSha256"] = serde_json::json!(sha);
            None
        }
        SecretMutation::BlobIntegrity => {
            // Keep the valid address and byte count; only stored bytes change.
            let sha = envelope.payload["ciphertextSha256"].as_str().unwrap();
            let mut corrupted = CIPHERTEXT.to_vec();
            corrupted[0] ^= 1;
            assert_eq!(
                engine
                    .write_with(&NoFaults, |tx| -> Result<(), StorageError> {
                        tx.execute(
                            "UPDATE binary_blobs SET bytes=?1 WHERE sha256=?2",
                            (&corrupted, sha),
                        )
                        .map_err(StorageError::persist_public)?;
                        Ok(())
                    })
                    .unwrap(),
                TxnOutcome::Committed(())
            );
            None
        }
        SecretMutation::DeclaredLength => {
            envelope.payload["byteLength"] = serde_json::json!(CIPHERTEXT.len() + 1);
            Some("secret ciphertext blob does not match declared metadata")
        }
        SecretMutation::NegativeLength => {
            envelope.payload["byteLength"] = serde_json::json!(-1);
            Some("secret ciphertext metadata is invalid")
        }
        SecretMutation::OversizedLength => {
            envelope.payload["byteLength"] = serde_json::json!(MAX_SECRET_FILE_BYTES + 1);
            Some("secret ciphertext metadata is invalid")
        }
    };
    let result = apply_secret_envelope(&mut engine, &envelope, &NoFaults);
    if let Some(reason) = expected_reason {
        let outcome = result.expect("invalid metadata is recorded as a refusal");
        let ApplyDisposition::Refused(refusal) = outcome.primary else {
            panic!("{mutation:?} did not reach its intended refusal: {outcome:?}");
        };
        assert_eq!(refusal.reason.message(), reason, "{mutation:?}");
    } else {
        match mutation {
            SecretMutation::MissingHash => assert!(matches!(result, Err(SyncError::BlobInvalid))),
            SecretMutation::BlobIntegrity => assert!(matches!(
                result,
                Err(SyncError::Storage(StorageError::BlobIntegrity { .. }))
            )),
            _ => unreachable!(),
        }
    }
    let counts: (i64, i64) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM secret_files), (SELECT COUNT(*) FROM secret_moments)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap();
    assert_eq!(counts, (0, 0), "{mutation:?} must not write secret state");
}

#[test]
fn secret_mutations_reach_their_intended_validation() {
    let (_scratch, mut engine, envelope) = secret_fixture();
    assert_secret_applies(&mut engine, &envelope);
    for mutation in SECRET_MUTATIONS {
        assert_secret_mutation_refused(mutation);
    }
}

fn apply_and_count(
    envelope: &ReplicationEnvelope,
) -> (Result<ApplyDisposition<()>, SyncError>, usize) {
    let (_scratch, _, mut engine) = open_store();
    let mut calls = 0;
    let result = apply_envelope_with(&mut engine, envelope, &NoFaults, |_, _| {
        calls += 1;
        Ok(())
    });
    (result.map(|outcome| outcome.primary), calls)
}

#[track_caller]
fn assert_boundary(envelope: &ReplicationEnvelope, rejection: Option<&str>) {
    let (result, calls) = apply_and_count(envelope);
    if let Some(expected) = rejection {
        let Err(SyncError::InvalidInput { reason }) = result else {
            panic!("expected {expected}, got {result:?}");
        };
        assert_eq!(reason, expected);
        assert_eq!(calls, 0);
    } else {
        assert_eq!(result.unwrap(), ApplyDisposition::Applied(()));
        assert_eq!(calls, 1);
    }
}

#[test]
fn identifier_limits_count_utf8_bytes_before_mutation() {
    for id in ["a".repeat(512), "é".repeat(256)] {
        for (bytes, suffix) in [(512, ""), (513, "x")] {
            let value = format!("{id}{suffix}");
            assert_eq!(value.len(), bytes);
            let over = bytes > 512;
            let mut envelope = valid_envelope(serde_json::Value::Null);
            envelope.workspace_id = value.clone();
            assert_boundary(
                &envelope,
                over.then_some("workspace_id must be non-empty and bounded"),
            );
            let mut envelope = valid_envelope(serde_json::Value::Null);
            envelope.origin_id = value;
            assert_boundary(
                &envelope,
                over.then_some("origin_id must be non-empty and bounded"),
            );
        }
    }
}

#[test]
fn serialized_payload_boundary_is_enforced_before_mutation() {
    for unit in ["x", "\u{0000}", "界"] {
        for bytes in [
            MAX_PAYLOAD_JSON_BYTES - 1,
            MAX_PAYLOAD_JSON_BYTES,
            MAX_PAYLOAD_JSON_BYTES + 1,
        ] {
            let unit_bytes = serde_json::to_vec(unit).unwrap().len() - 2;
            let body_bytes = bytes - 2;
            let text = format!(
                "{}{}",
                unit.repeat(body_bytes / unit_bytes),
                "x".repeat(body_bytes % unit_bytes)
            );
            let envelope = valid_envelope(serde_json::json!(text));
            assert_eq!(serde_json::to_vec(&envelope.payload).unwrap().len(), bytes);
            assert_boundary(
                &envelope,
                (bytes > MAX_PAYLOAD_JSON_BYTES).then_some("payload exceeds the relay limit"),
            );
        }
    }
}

proptest! {
    #![proptest_config(crate::store_config())]

    #[test]
    fn structurally_random_envelopes_fail_closed_before_any_mutation(
        envelope in arbitrary_envelope(),
    ) {
        let (result, calls) = apply_and_count(&envelope);

        if !looks_structurally_valid(&envelope) {
            prop_assert!(
                result.is_err(),
                "a structurally-invalid envelope must be refused: {envelope:?}"
            );
            prop_assert_eq!(
                calls,
                0,
                "validate() must reject BEFORE the mutation closure ever runs"
            );
        }
        else if envelope.origin_seq == 0 {
            prop_assert_eq!(result.unwrap(), ApplyDisposition::Applied(()));
            prop_assert_eq!(calls, 1);
        } else {
            prop_assert!(matches!(result, Err(SyncError::SequenceGap)));
            prop_assert_eq!(calls, 0);
        }
    }
}
