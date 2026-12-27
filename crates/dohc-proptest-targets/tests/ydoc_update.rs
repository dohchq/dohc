//! `Ydoc::apply` and `Ydoc::validate_update` check Yjs v1 updates before
//! decoding them with yrs. Both must return normally even on malformed
//! input. A process abort would end the test run before any assertion.

use dohc_engine_collab::ydoc::Ydoc;
use proptest::prelude::*;

/// Byte-exact regression case for the yrs 0.27.3 `char`-decode abort.
/// The pre-validator that guards `Ydoc::apply` must reject it with an `Err`.
#[test]
fn known_crash_witness_yrs_char_decode_ub() {
    let bytes: [u8; 41] = [
        0x0a, 0x06, 0x08, 0x94, 0x4b, 0x44, 0xa1, 0x2f, 0x63, 0x19, 0x03, 0x5f, 0xcb, 0xa3, 0xfc,
        0xb8, 0x5e, 0x48, 0xdd, 0xd4, 0xb4, 0xe5, 0x09, 0x27, 0x56, 0x51, 0xd9, 0xa8, 0xeb, 0x9f,
        0xf6, 0xfc, 0xae, 0x1d, 0xbd, 0x17, 0xee, 0x48, 0x42, 0xb4, 0x02,
    ];
    let doc = Ydoc::wire();
    // The pre-validator rejects the malformed bytes before
    // `Update::decode_v1` runs, so the process survives to make this
    // assertion.
    let result = doc.apply(&bytes);
    assert!(
        result.is_err(),
        "the known UB-triggering witness must be rejected fail-closed, not silently accepted"
    );
    assert!(Ydoc::validate_update(&bytes).is_err());
}

/// A `ContentDeleted` item declares its span as one wire varint (up to
/// `u32::MAX`) that yrs stores as one count. The pre-validator
/// (`replay_parity::scan_v1`, run first by `Ydoc::apply`) must not
/// materialize one tombstone identity per clock: this ~15-byte update would
/// drive ~4.29 billion `BTreeMap` inserts from untrusted peer bytes. It must
/// return, accepting or rejecting, in constant memory.
#[test]
fn deleted_content_huge_len_does_not_exhaust_memory() {
    let bytes: Vec<u8> = vec![
        0x01, // clients_len
        0x01, // blocks_len
        0x09, // client
        0x00, // clock
        0x01, // info: ContentDeleted, no origins
        0x01, // parent_info: named root follows
        0x01, b'r', // root name "r"
        0xff, 0xff, 0xff, 0xff, 0x0f, // ContentDeleted len = u32::MAX (varint)
        0x00, // empty delete set
    ];
    let doc = Ydoc::wire();
    // The only forbidden outcome is an out-of-memory abort; the accept/reject
    // verdict is immaterial, mere completion is the property under test.
    let _ = doc.apply(&bytes);
    let _ = Ydoc::validate_update(&bytes);
}

/// LEB128 unsigned varint, matching yrs' `write_var` wire encoding.
fn push_varint(out: &mut Vec<u8>, mut n: u64) {
    loop {
        let byte = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            out.push(byte);
            break;
        }
        out.push(byte | 0x80);
    }
}

/// Emit one v1-wire `Any` value driven by `script` (a proptest-random byte
/// tape), bounded at `depth`. This is deliberately structure-AWARE: it reaches
/// the exact fields uniform-random/byte-flip corpora almost never hit -- every
/// numeric variant (`i64`/`f32`/`f64`/`BigInt`), strings (including invalid
/// UTF-8, so the pre-validator's checked decode is exercised), and arbitrarily
/// nested `Array`/`Map`. A returned value is always a completely-consumable
/// `Any` on the wire, so the surrounding update stays structurally valid up to
/// the content payload.
fn emit_any(out: &mut Vec<u8>, script: &[u8], pos: &mut usize, depth: usize) {
    let tag = script.get(*pos).copied().unwrap_or(126);
    *pos += 1;
    // Past the depth budget, force a scalar so the value always terminates.
    let selector = if depth == 0 { tag % 8 } else { tag % 10 };
    match selector {
        0 => out.push(127), // Undefined
        1 => out.push(126), // Null
        2 => {
            out.push(125); // Number(i64 as f64)
            push_varint(out, next_u64(script, pos));
        }
        3 => {
            out.push(124); // Number(f32)
            out.extend_from_slice(&next_u32(script, pos).to_le_bytes());
        }
        4 => {
            out.push(123); // Number(f64)
            out.extend_from_slice(&next_u64(script, pos).to_le_bytes());
        }
        5 => {
            out.push(122); // BigInt(i64)
            out.extend_from_slice(&next_u64(script, pos).to_le_bytes());
        }
        6 => out.push(if next_u64(script, pos) & 1 == 0 {
            121
        } else {
            120
        }), // Bool
        7 => {
            out.push(119); // String -- length-prefixed raw bytes (maybe invalid UTF-8)
            let len = (script.get(*pos).copied().unwrap_or(0) % 6) as usize;
            *pos += 1;
            push_varint(out, len as u64);
            for _ in 0..len {
                out.push(script.get(*pos).copied().unwrap_or(0xff));
                *pos += 1;
            }
        }
        8 => {
            out.push(117); // Array
            let n = (script.get(*pos).copied().unwrap_or(0) % 4) as u64;
            *pos += 1;
            push_varint(out, n);
            for _ in 0..n {
                emit_any(out, script, pos, depth - 1);
            }
        }
        _ => {
            out.push(118); // Map
            let n = (script.get(*pos).copied().unwrap_or(0) % 4) as u64;
            *pos += 1;
            push_varint(out, n);
            for i in 0..n {
                let key = [b'k', b'0' + (i as u8 % 10)];
                push_varint(out, key.len() as u64);
                out.extend_from_slice(&key);
                emit_any(out, script, pos, depth - 1);
            }
        }
    }
}

fn next_u64(script: &[u8], pos: &mut usize) -> u64 {
    let mut v = 0u64;
    for _ in 0..8 {
        v = (v << 8) | script.get(*pos).copied().unwrap_or(0) as u64;
        *pos += 1;
    }
    v
}

fn next_u32(script: &[u8], pos: &mut usize) -> u32 {
    let mut v = 0u32;
    for _ in 0..4 {
        v = (v << 8) | script.get(*pos).copied().unwrap_or(0) as u32;
        *pos += 1;
    }
    v
}

/// A valid v1 outer frame (1 client / 1 block / named root) wrapping a single
/// content block of `kind`, whose payload is generated by `emit_any` from
/// `script`. Covers `ContentAny` (kind 8) and `ContentDoc`/sub-document options
/// (kind 9 -- a guid string plus an options `Any`), the two content kinds
/// that random corpora almost never reach.
fn structured_update(kind: u8, script: &[u8], depth: usize) -> Vec<u8> {
    let mut out: Vec<u8> = vec![
        0x01, // clients_len
        0x01, // blocks_len
        0x09, // client
        0x00, // clock
        kind, // info == content ref (no origins, no parent-sub)
        0x01, // parent_info: named root follows
        0x01, b'r', // root name "r"
    ];
    match kind {
        0x08 => {
            // ContentAny: a length-prefixed list of Any values.
            let n = (script.first().copied().unwrap_or(1) % 3 + 1) as u64;
            push_varint(&mut out, n);
            let mut pos = 1;
            for _ in 0..n {
                emit_any(&mut out, script, &mut pos, depth);
            }
        }
        _ => {
            // ContentDoc: a guid string then an options Any (a map on the wire).
            let guid = b"guid";
            push_varint(&mut out, guid.len() as u64);
            out.extend_from_slice(guid);
            emit_any(&mut out, script, &mut 0, depth);
        }
    }
    out.push(0x00); // empty delete set
    out
}

proptest! {
    /// Keep the outer frame valid while varying its content and sub-document options.
    #[test]
    fn structured_content_never_aborts(
        kind_any in prop::bool::ANY,
        script in prop::collection::vec(any::<u8>(), 0..96),
        depth in 0usize..8,
    ) {
        let kind = if kind_any { 0x08 } else { 0x09 };
        let bytes = structured_update(kind, &script, depth);
        let doc = Ydoc::wire();
        // Integration can still fail after decoding succeeds, so the two
        // results need not agree.
        let _ = Ydoc::validate_update(&bytes);
        let _ = doc.apply(&bytes);
    }

    /// Overwriting bytes in a real update can leave it valid.
    #[test]
    fn mutated_valid_updates_never_abort(
        mutations in prop::collection::vec((any::<usize>(), any::<u8>()), 0..12),
    ) {
        let seed_doc = Ydoc::wire();
        seed_doc.frontmatter_set("title", "mutation seed \u{1F600}").unwrap();
        seed_doc.richdoc_append_paragraph("mutation seed paragraph \u{10437}");
        let mut bytes = seed_doc.encode_full_state();
        prop_assert!(!bytes.is_empty(), "the populated seed must encode to bytes");
        for (idx, value) in mutations {
            let at = idx % bytes.len();
            bytes[at] = value;
        }
        let doc = Ydoc::wire();
        let _ = doc.apply(&bytes);
    }

    /// Exercise the public apply path across a wide range of nesting depths.
    /// Either acceptance or rejection must return control to the caller.
    #[test]
    fn nested_any_never_aborts(depth in 0usize..20_000) {
        // clients_len=1, blocks_len=1, client=9, clock=0,
        // info=0x08 (ContentAny), parent_info=1, root name "t", ContentAny len=1
        let mut bytes: Vec<u8> = vec![0x01, 0x01, 0x09, 0x00, 0x08, 0x01, 0x01, b't', 0x01];
        for _ in 0..depth {
            bytes.push(117); // Any::Array
            bytes.push(0x01); // len = 1
        }
        bytes.push(126); // innermost Any::Null
        bytes.push(0x00); // empty delete set
        let doc = Ydoc::wire();
        let _ = doc.apply(&bytes);
    }
}
