//! Standard padded base64 on disk and on the wire. Replicated fields require
//! canonical encoding. Key files also accept the desktop reader's forgiving
//! alphabet and padding rules.

use crate::error::CryptoError;
use base64::{Engine as _, encoded_len, engine::general_purpose::STANDARD};

/// Standard padded base64.
#[must_use]
pub fn encode_standard(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

#[inline]
fn decode_symbol(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

/// Accept both base64 alphabets, skip stray bytes and stop at the first
/// equals sign. As in Node, a lone trailing symbol emits no byte.
#[must_use]
pub fn forgiving_decode(input: &str) -> Vec<u8> {
    decode_symbols(input.bytes())
}

pub(crate) fn decode_symbols(input: impl Iterator<Item = u8>) -> Vec<u8> {
    // Keep only the bits needed for the next byte. Key files can then
    // zeroize the one output buffer without a second copy of all symbols.
    let mut out = Vec::with_capacity(input.size_hint().1.unwrap_or(0) / 4 * 3 + 2);
    let mut bits = 0u16;
    let mut pending = 0;
    for symbol in input.take_while(|b| *b != b'=').filter_map(decode_symbol) {
        bits = (bits << 6) | u16::from(symbol);
        pending += 6;
        if pending >= 8 {
            pending -= 8;
            out.push((bits >> pending) as u8);
        }
    }
    out
}

/// Reject a size mismatch before allocating. STANDARD requires canonical
/// padding and zero trailing bits. The decoded length distinguishes inputs
/// with the same padded length.
pub fn strict_decode_exact(input: &str, expected_len: usize) -> Result<Vec<u8>, CryptoError> {
    if encoded_len(expected_len, true) != Some(input.len()) {
        return Err(CryptoError::InvalidBase64);
    }
    let bytes = STANDARD
        .decode(input)
        .map_err(|_| CryptoError::InvalidBase64)?;
    if bytes.len() != expected_len {
        return Err(CryptoError::InvalidBase64);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_encoding_uses_the_padded_alphabet() {
        for (bytes, text) in [
            (b"".as_slice(), ""),
            (&[0xfb], "+w=="),
            (&[0xfb, 0xff], "+/8="),
            (&[0xfb, 0xff, 0xbf], "+/+/"),
        ] {
            assert_eq!(encode_standard(bytes), text);
            assert_eq!(strict_decode_exact(text, bytes.len()).unwrap(), bytes);
        }
        assert_eq!(forgiving_decode("-_-_"), [0xfb, 0xff, 0xbf]);
    }

    #[test]
    fn forgiving_round_trips_canonical() {
        for len in 0..40usize {
            let bytes: Vec<u8> = (0..len).map(|i| (i * 13 + 5) as u8).collect();
            let encoded = encode_standard(&bytes);
            assert_eq!(forgiving_decode(&encoded), bytes, "len {len}");
        }
    }

    #[test]
    fn forgiving_skips_whitespace_and_invalid() {
        // Whitespace and stray punctuation are ignored (Node Buffer parity).
        let canonical = encode_standard(b"hello world");
        let noisy = format!(" {canonical} \n\t");
        assert_eq!(forgiving_decode(&noisy), b"hello world");
        let interleaved: String = canonical.chars().flat_map(|c| [c, '#']).collect();
        assert_eq!(forgiving_decode(&interleaved), b"hello world");
    }

    #[test]
    fn forgiving_drops_lone_trailing_symbol() {
        // "AAAAA" = 5 symbols → one full group (3 bytes) + a lone symbol dropped.
        assert_eq!(forgiving_decode("AAAAA"), vec![0u8, 0, 0]);
    }

    #[test]
    fn forgiving_treats_equals_as_terminator_like_node() {
        // Node's Buffer.from(str, "base64") stops at the first '=' (verified
        // against Node v24). A filter-everything decoder would diverge here.
        assert_eq!(forgiving_decode("AB==CD"), vec![0u8]);
        assert_eq!(forgiving_decode("AA=A"), vec![0u8]);
        assert_eq!(forgiving_decode("A=A=A"), Vec::<u8>::new());
        assert_eq!(forgiving_decode("AA=="), vec![0u8]);
    }

    #[test]
    fn strict_decode_exact_enforces_canonical_and_length() {
        let bytes = [0xde, 0xad, 0xbe, 0xef];
        let encoded = encode_standard(&bytes);
        assert_eq!(strict_decode_exact(&encoded, 4).unwrap(), bytes);
        assert!(strict_decode_exact(&encoded, 3).is_err());
        assert!(strict_decode_exact(&encoded, 5).is_err());
        for text in ["-w==", "AA", "AB==", "A==="] {
            assert_eq!(
                strict_decode_exact(text, 1),
                Err(CryptoError::InvalidBase64)
            );
        }
        assert!(strict_decode_exact(&format!(" {encoded}"), 4).is_err());
        assert!(strict_decode_exact("!!!!", 3).is_err());
    }
}
