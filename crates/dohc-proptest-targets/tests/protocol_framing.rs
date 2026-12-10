//! Fuzz coverage for IPC framing and protocol validation.
//!
//! Surfaces under test: `dohc_engine_protocol::frame::FrameDecoder`
//! (incremental frame decode over a byte stream fed in arbitrary chunks --
//! simulating a hostile/corrupt client over stdio) and
//! `dohc_engine_protocol::wire::decode_control` (JSON envelope decode of a
//! frame's payload).
//!
//! Properties asserted for every generated/mutated input:
//! - **No panic** (implicit: proptest fails the case on any panic).
//! - **No unbounded growth**: an oversized/adversarial length claim in the
//!   frame header is refused from the header alone, before any payload is
//!   buffered (frame.rs's own documented contract) -- the decoder's internal
//!   buffer never grows past what has actually been pushed to it.
//! - **Fail-closed, and POISONED**: `FrameDecoder` is documented as
//!   poisoning itself on any error -- once `next_frame()` returns `Err`,
//!   every subsequent call must return the identical error, never silently
//!   resynchronize onto a different (and therefore potentially desynced)
//!   frame boundary.

use dohc_engine_protocol::error::FrameDecodeError;
use dohc_engine_protocol::frame::{
    Frame, FrameDecoder, encode_blob_chunk_frame, encode_control_frame,
};
use dohc_engine_protocol::limits::WireLimits;
use dohc_engine_protocol::wire::decode_control;
use proptest::prelude::*;

fn drain_and_check_poison(bytes: &[u8]) -> usize {
    let mut decoder = FrameDecoder::new(WireLimits::default());
    decoder.push(bytes);
    let mut total_payload = 0usize;
    let mut first_error = None;
    loop {
        match decoder.next_frame() {
            Ok(Some(Frame::Control(payload))) => total_payload += payload.len(),
            Ok(Some(Frame::BlobChunk { bytes, .. })) => total_payload += bytes.len(),
            Ok(None) => break,
            Err(error) => {
                if let Some(first) = &first_error {
                    assert_eq!(
                        &error, first,
                        "a poisoned decoder must repeat the SAME error, not drift"
                    );
                } else {
                    first_error = Some(error);
                }
                // A poisoned decoder must keep repeating -- probe it a few
                // more times to prove it never silently recovers.
                for _ in 0..3 {
                    let repeat = decoder.next_frame().expect_err("stays poisoned");
                    assert_eq!(&repeat, first_error.as_ref().unwrap());
                }
                break;
            }
        }
    }
    total_payload
}

/// Ignore transient "need more bytes" results, retaining all frames and the
/// first terminal error. Later pushes must not recover a poisoned decoder.
fn decode_schedule(
    chunks: impl IntoIterator<Item = impl AsRef<[u8]>>,
) -> (Vec<Frame>, Option<FrameDecodeError>) {
    let mut decoder = FrameDecoder::new(WireLimits::default());
    let mut frames = Vec::new();
    let mut terminal = None;
    for chunk in chunks {
        decoder.push(chunk.as_ref());
        if let Some(error) = &terminal {
            assert_eq!(
                &decoder.next_frame().expect_err("stays poisoned after push"),
                error
            );
            continue;
        }
        loop {
            match decoder.next_frame() {
                Ok(Some(frame)) => frames.push(frame),
                Ok(None) => break,
                Err(error) => {
                    for _ in 0..3 {
                        assert_eq!(decoder.next_frame().expect_err("stays poisoned"), error);
                    }
                    terminal = Some(error);
                    break;
                }
            }
        }
    }
    (frames, terminal)
}

fn encode_frames(frames: &[Frame]) -> Vec<u8> {
    let limits = WireLimits::default();
    frames
        .iter()
        .flat_map(|frame| match frame {
            Frame::Control(payload) => encode_control_frame(payload, &limits).unwrap(),
            Frame::BlobChunk {
                stream_id,
                fin,
                bytes,
            } => encode_blob_chunk_frame(*stream_id, *fin, bytes, &limits).unwrap(),
        })
        .collect()
}

proptest! {
    #[test]
    fn arbitrary_bytes_never_panic_and_never_fabricate_data(bytes in prop::collection::vec(any::<u8>(), 0..4096)) {
        let total_payload = drain_and_check_poison(&bytes);
        prop_assert!(total_payload <= bytes.len());
    }

    /// An over-limit payload-length claim in a tiny 12-byte header (with NO
    /// payload bytes following) must be rejected immediately with an `Err`,
    /// decided from the header alone rather than waiting for the claimed bytes
    /// to arrive. (This asserts header-driven rejection; it does not directly
    /// measure the decoder's internal buffer size, which is private.)
    #[test]
    fn oversized_length_claim_is_refused_from_the_header(claimed_len in any::<u32>()) {
        let mut header = Vec::with_capacity(12);
        header.extend_from_slice(b"DOP1");
        header.push(1); // control frame type
        header.push(0); // flags
        header.extend_from_slice(&[0, 0]); // reserved
        header.extend_from_slice(&claimed_len.to_le_bytes());

        let mut decoder = FrameDecoder::new(WireLimits::default());
        decoder.push(&header);
        let outcome = decoder.next_frame();
        if u64::from(claimed_len) > u64::from(WireLimits::default().max_frame_bytes) {
            prop_assert!(outcome.is_err(), "an oversized length claim must be refused immediately");
        }
    }
}

#[test]
fn every_split_preserves_frames_and_terminal_error() {
    let frames = vec![
        Frame::Control(b"first".to_vec()),
        Frame::BlobChunk {
            stream_id: 7,
            fin: false,
            bytes: vec![0, 255, 3],
        },
        Frame::BlobChunk {
            stream_id: 7,
            fin: true,
            bytes: Vec::new(),
        },
        Frame::Control(b"last".to_vec()),
    ];
    for malformed_tail in [false, true] {
        let mut bytes = encode_frames(&frames);
        let terminal = if malformed_tail {
            bytes.extend_from_slice(b"BAD!\x01\0\0\0\0\0\0\0");
            bytes.extend(encode_frames(&frames[..1]));
            Some(FrameDecodeError::BadMagic(*b"BAD!"))
        } else {
            None
        };
        let expected = (frames.clone(), terminal);
        assert_eq!(decode_schedule([&bytes]), expected);
        assert_eq!(decode_schedule(bytes.chunks(1)), expected);
        for split in 0..=bytes.len() {
            assert_eq!(
                decode_schedule([&bytes[..split], &bytes[split..]]),
                expected,
                "split {split}, malformed tail {malformed_tail}"
            );
        }
    }
}

#[test]
fn hostile_envelope_payloads_yield_typed_errors() {
    let limits = WireLimits::default();
    for payload in [
        &b"{}"[..],
        br#"{"type":"nope"}"#,
        br#"{"type":"cancel"}"#,
        br#"{"type":"cancel","id":"not-a-number"}"#,
        br#"[1,2,3]"#,
        br#"null"#,
    ] {
        assert!(
            decode_control(payload, &limits).is_err(),
            "{payload:?} must be refused"
        );
    }
    let mut deep = String::new();
    deep.push_str(&"[".repeat(4000));
    deep.push_str(&"]".repeat(4000));
    assert!(decode_control(deep.as_bytes(), &limits).is_err());
    assert!(decode_control(br#"{"type":"cancel","id":5}"#, &limits).is_ok());
}
