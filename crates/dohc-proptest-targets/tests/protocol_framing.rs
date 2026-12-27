//! IPC framing tests cover header-only decisions, chunk boundaries and
//! whether the decoder keeps returning the first terminal error.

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
    #[test]
    fn control_header_decides_whether_to_wait_for_a_payload(
        len in prop_oneof![Just(0u32), 1..=WireLimits::default().max_frame_bytes, any::<u32>()],
    ) {
        let limits = WireLimits::default();
        let max = limits.max_frame_bytes;
        let mut header = encode_control_frame(&[], &limits).unwrap();
        header[8..].copy_from_slice(&len.to_le_bytes());
        let expected = match len {
            0 => (vec![Frame::Control(Vec::new())], None),
            _ if len <= max => (vec![], None),
            _ => (vec![], Some(FrameDecodeError::ControlFrameTooLarge { len, max })),
        };
        prop_assert_eq!(decode_schedule([header]), expected);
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
