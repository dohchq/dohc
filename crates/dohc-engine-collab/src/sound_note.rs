//! What an update must leave true of the note it is appended to.
//!
//! The replay-parity gate judges an update from its bytes and from facts
//! about the note. What yrs then does when it stores the update is not in
//! either: it cuts a block at the edge of what the note already holds, joins
//! waiting blocks, and gives an item the collection and key of the items it
//! lands beside. Three properties of a note can be lost that way, and a note
//! without them cannot be put right by a later update.
//!
//! - **Exact.** Every item's length is its content's length.
//! - **Placed.** Every stored item sits beside items of its own collection
//!   and key.
//! - **Replays.** A fresh document that takes what the note has stored ends
//!   up at the note's clocks and deletions.
//!
//! A note that is not exact or not placed stands at clocks its own full state
//! does not encode, and the gate can end up refusing every later update. A
//! note that does not replay never folds again.
//!
//! Each is read from the note itself, before and after the update is applied
//! to it, by every path that writes the update as a row. The note is the one
//! loaded from those rows or the writer cache's note for them, so what yrs
//! did to it is what a later load holds, and nothing here argues about how
//! yrs cuts or orders blocks. An update is refused only when the note had a
//! property before and lacks it after. A note that already lacks one is left
//! as it is on that one, and is still judged on the others. A lineage's base
//! is the update its empty note takes, and an empty note has all three.

use yrs::IdSet;

use crate::{CollabError, Ydoc};

/// What yrs did when a note stored an update.
#[derive(Debug)]
pub(crate) struct Stored {
    /// Everything it deleted, named by the update or not.
    pub deleted: IdSet,
    /// Whether anything waited in the note before or after. Only the note can
    /// tell what became of it.
    pub waiting: bool,
}

/// What was true of a note before an update was applied to it.
pub(crate) struct Before {
    exact: bool,
    placed: bool,
    /// `None` when the update cannot change whether the note replays.
    replays: Option<bool>,
}

impl Before {
    /// Read `note` before it takes `update`.
    ///
    /// Whether the note replays is read only when the update can change it:
    /// the note has something waiting or a gap, so blocks may be stored out
    /// of their clients' clock order, or the update carries a clock the note
    /// already holds, so yrs places the new part itself. Any other update is
    /// stored whole as written, each client's blocks in clock order after
    /// what they depend on, which is an order a replay can follow.
    pub(crate) fn read(note: &Ydoc, update: &[u8]) -> Result<Self, CollabError> {
        contained(|| {
            let may_reorder = note.has_pending_dependencies()
                || note.has_skipped_clocks()
                || crate::replay_parity::carries_known_clock(note, update)?;
            Ok(Before {
                exact: note.first_inexact_item().is_none(),
                placed: note.first_misplaced_item().is_none(),
                replays: may_reorder.then(|| replays(note)),
            })
        })
    }

    /// Refuse the update `note` now holds if it took from the note something
    /// the note had.
    pub(crate) fn still_holds(&self, note: &Ydoc) -> Result<(), CollabError> {
        contained(|| {
            if self.exact && note.first_inexact_item().is_some() {
                return Err(refused(
                    "the update would leave an item whose length is not its content's",
                ));
            }
            if self.placed && note.first_misplaced_item().is_some() {
                return Err(refused(
                    "the update would leave an item beside one of another collection or key",
                ));
            }
            if self.replays == Some(true) && !replays(note) {
                return Err(refused(
                    "the update would leave a note its own stored state does not rebuild",
                ));
            }
            Ok(())
        })
    }
}

/// Apply `update` to `note`, the note its row is being appended to, and
/// refuse it if it takes from the note something the note had. After a
/// refusal the note holds the update all the same: the caller drops it.
pub(crate) fn apply(note: &Ydoc, update: &[u8]) -> Result<Stored, CollabError> {
    let before = Before::read(note, update)?;
    let mut stored = Stored {
        deleted: IdSet::new(),
        waiting: note.has_pending_dependencies(),
    };
    contained(|| note.apply_seeing_deletions(update, |ranges| stored.deleted.clone_from(ranges)))?;
    before.still_holds(note)?;
    stored.waiting |= note.has_pending_dependencies();
    Ok(stored)
}

/// Apply an update that was judged elsewhere, with yrs contained.
pub(crate) fn apply_unjudged(note: &Ydoc, update: &[u8]) -> Result<(), CollabError> {
    contained(|| note.apply(update))
}

/// Refuse `base`, which `note` has taken on nothing, as any other update the
/// lineage's empty note takes.
pub(crate) fn check_base(note: &Ydoc, base: &[u8]) -> Result<(), CollabError> {
    Before::read(&Ydoc::wire(), base)?.still_holds(note)
}

/// The fold's own read-back, taken on what the note has stored. With nothing
/// waiting that is the note's full state, and this is the proof a fold asks
/// for before it prunes.
fn replays(note: &Ydoc) -> bool {
    crate::durable::snapshot_reads_back(note, &note.encode_stored_state())
}

fn refused(reason: &str) -> CollabError {
    CollabError::ReplayParityViolation {
        reason: reason.to_owned(),
    }
}

/// yrs can unwind on input the gate let through. This runs inside the
/// append's transaction, so an unwind is a refusal.
fn contained<T>(work: impl FnOnce() -> Result<T, CollabError>) -> Result<T, CollabError> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).unwrap_or_else(|_| {
        Err(refused(
            "applying the update failed to complete; rejected fail-closed",
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `text` as one item of `client` at `clock` under the plain text.
    fn text_at(client: u8, clock: u8, text: &str) -> Vec<u8> {
        let mut update = vec![1, 1, client, clock, 0x04, 1, 9];
        update.extend_from_slice(b"plainText");
        update.push(u8::try_from(text.len()).expect("a short text"));
        update.extend_from_slice(text.as_bytes());
        update.push(0);
        update
    }

    /// `text` as one item of `client` at `clock`, placed before `right`.
    fn text_before(client: u8, clock: u8, right: (u8, u8), text: &str) -> Vec<u8> {
        let mut update = vec![1, 1, client, clock, 0x44, right.0, right.1];
        update.push(u8::try_from(text.len()).expect("a short text"));
        update.extend_from_slice(text.as_bytes());
        update.push(0);
        update
    }

    fn note_holding(updates: &[Vec<u8>]) -> Ydoc {
        let note = Ydoc::wire();
        for update in updates {
            note.apply(update).expect("the update applies");
        }
        note
    }

    fn refusal(note: &Ydoc, update: &[u8]) -> String {
        match apply(note, update) {
            Err(CollabError::ReplayParityViolation { reason }) => reason,
            other => panic!("the update was answered {other:?}"),
        }
    }

    /// Client 2's first item with a collected block over client 1's first
    /// clock. Text waiting for that item is cut where the block ends.
    fn awaited_item_and_collected_block() -> Vec<u8> {
        let mut update = vec![2, 1, 2, 0, 0x04, 1, 9];
        update.extend_from_slice(b"plainText");
        update.extend_from_slice(&[1, b'b', 1, 1, 0, 0, 1, 0]);
        update
    }

    #[test]
    fn an_update_that_cuts_waiting_text_inside_an_emoji_is_refused() {
        let note = note_holding(&[text_before(1, 0, (2, 0), "\u{1f600}x")]);
        let reason = refusal(&note, &awaited_item_and_collected_block());
        assert!(reason.contains("length is not its content's"), "{reason}");
    }

    #[test]
    fn an_update_that_puts_an_item_between_two_collections_is_refused() {
        let note = note_holding(&[keyed_value_and_letter()]);
        let reason = refusal(&note, &letter_between_the_two());
        assert!(reason.contains("another collection or key"), "{reason}");
    }

    #[test]
    fn an_update_that_leaves_a_note_its_stored_state_does_not_rebuild_is_refused() {
        // Client 1's second letter is stored past a gap. Its first letter
        // then names the second as its right neighbour.
        let note = note_holding(&[text_before(1, 1, (2, 0), "b"), text_at(2, 0, "t")]);
        let mut first_and_second = vec![1, 2, 1, 0, 0x44, 1, 1, 1, b'a'];
        first_and_second.extend_from_slice(&[0x44, 2, 0, 1, b'b', 0]);
        let reason = refusal(&note, &first_and_second);
        assert!(reason.contains("does not rebuild"), "{reason}");
    }

    #[test]
    fn whether_a_note_replays_is_read_only_when_the_update_can_change_it() {
        let settled = note_holding(&[text_at(1, 0, "ab")]);
        let reads_replay = |note: &Ydoc, update: &[u8]| {
            Before::read(note, update)
                .expect("the note is read")
                .replays
        };
        // Appended after everything the note holds.
        assert_eq!(reads_replay(&settled, &text_at(2, 0, "z")), None);
        // A clock the note already holds.
        assert_eq!(reads_replay(&settled, &text_at(1, 0, "abc")), Some(true));
        // Something waits in the note.
        let waiting = note_holding(&[text_before(1, 0, (2, 0), "a")]);
        assert_eq!(reads_replay(&waiting, &text_at(3, 0, "z")), Some(true));
        // Clocks are stored past a gap.
        let gapped = note_holding(&[text_before(1, 1, (2, 0), "b"), text_at(2, 0, "t")]);
        assert_eq!(reads_replay(&gapped, &text_at(3, 0, "z")), Some(true));
    }

    /// A keyed value under one root and a letter under the plain text.
    fn keyed_value_and_letter() -> Vec<u8> {
        let mut update = vec![2, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
        update.extend_from_slice(&[1, 10, 0, 0x04, 1, 9]);
        update.extend_from_slice(b"plainText");
        update.extend_from_slice(&[1, b'a', 0]);
        update
    }

    /// One letter placed after that letter and before that keyed value.
    fn letter_between_the_two() -> Vec<u8> {
        vec![1, 1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0]
    }

    #[test]
    fn a_note_that_already_lacks_a_property_is_not_judged_on_it() {
        let note = note_holding(&[text_before(1, 0, (2, 0), "\u{1f600}x")]);
        apply_unjudged(&note, &awaited_item_and_collected_block()).expect("applies");
        assert!(note.first_inexact_item().is_some());
        apply(&note, &text_at(3, 0, "z")).expect("an ordinary edit");
    }

    #[test]
    fn a_note_that_lacks_one_property_is_still_judged_on_the_others() {
        // Not exact, and still placed.
        let note = note_holding(&[text_before(1, 0, (2, 0), "\u{1f600}x")]);
        apply_unjudged(&note, &awaited_item_and_collected_block()).expect("applies");
        assert!(note.first_inexact_item().is_some());
        apply(&note, &keyed_value_and_letter()).expect("an ordinary edit");
        let reason = refusal(&note, &letter_between_the_two());
        assert!(reason.contains("another collection or key"), "{reason}");

        // Not placed, and still exact.
        let note = note_holding(&[keyed_value_and_letter()]);
        apply_unjudged(&note, &letter_between_the_two()).expect("applies");
        assert!(note.first_misplaced_item().is_some());
        apply(&note, &text_before(1, 0, (2, 0), "\u{1f600}x")).expect("waiting text");
        let reason = refusal(&note, &awaited_item_and_collected_block());
        assert!(reason.contains("length is not its content's"), "{reason}");
    }

    #[test]
    fn a_base_is_judged_as_the_update_an_empty_note_takes() {
        let base = |updates: &[Vec<u8>]| {
            let merged = crate::merge_updates(updates).expect("the updates merge");
            let note = Ydoc::wire();
            note.apply(&merged).expect("the base applies");
            check_base(&note, &merged)
        };
        base(&[text_at(1, 0, "ab"), keyed_value_and_letter()]).expect("an ordinary base");
        let misplaced = base(&[keyed_value_and_letter(), letter_between_the_two()]);
        assert!(
            matches!(&misplaced, Err(CollabError::ReplayParityViolation { reason })
                if reason.contains("another collection or key")),
            "the base was answered {misplaced:?}"
        );
    }

    #[test]
    fn updates_that_arrive_out_of_order_or_again_are_taken() {
        let note = Ydoc::wire();
        for update in [
            text_at(7, 0, "aaaaa"),
            // Waits for client 8, then is stored past a gap, which fills.
            vec![1, 1, 7, 10, 0x84, 8, 3, 5, b'b', b'b', b'b', b'b', b'b', 0],
            text_at(8, 0, "ddddd"),
            vec![1, 1, 7, 5, 0x84, 7, 4, 5, b'c', b'c', b'c', b'c', b'c', 0],
            // The first block again, grown.
            text_at(7, 0, "aaaaaccccc"),
        ] {
            apply(&note, &update).expect("an honest update");
        }
        assert!(!note.has_pending_dependencies());
        assert!(!note.has_skipped_clocks());
    }
}
