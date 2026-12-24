//! Fuzz coverage for IPC framing.
//!
//! Surface under test: `dohc_engine_protocol::frame::FrameDecoder`
//! (incremental frame decode over a byte stream fed in arbitrary chunks --
//! simulating a hostile/corrupt client over stdio).
//!
//! Properties asserted:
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
use proptest::prelude::*;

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
