//! dohc: whether the items a document holds have the lengths their content has.
//!
//! An item's `len` is the number of clocks it holds: UTF-16 units for text.
//! When text is cut inside a surrogate pair, `split_str` rounds the cut to the
//! pair's end while `splice` sets both lengths from the offset, so one half
//! holds a clock more than its content and the other a clock less. The
//! document's clocks then disagree with what it encodes. The block store is
//! crate-private, so this module reads these facts for a caller that must
//! refuse an update that would leave such an item.
use crate::block::{Block, Item};
use crate::types::TypePtr;
use crate::{OffsetKind, ReadTxn, ID};

/// The first item, stored or still waiting for a block it depends on, whose
/// `len` is zero or is not its content's length. `None` for a document whose
/// clocks are what it encodes.
pub fn first_inexact_item<T: ReadTxn>(txn: &T) -> Option<ID> {
    let store = txn.store();
    let stored = store
        .blocks
        .iter()
        .flat_map(|(_, blocks)| blocks.iter())
        .filter_map(|block| block.as_item());
    let waiting = store.pending.iter().flat_map(|pending| {
        pending
            .update
            .blocks
            .clients
            .values()
            .flatten()
            .filter_map(|block| match block {
                Block::Item(item) => Some(&**item),
                _ => None,
            })
    });
    stored
        .chain(waiting)
        .find(|item| !holds_its_length(item))
        .map(|item| item.id)
}

/// Item lengths are stored in UTF-16 units whatever offsets the document
/// answers in.
fn holds_its_length(item: &Item) -> bool {
    item.len != 0 && item.len == item.content_len(OffsetKind::Utf16)
}

/// The first stored item that sits beside an item of another collection, or
/// of another key of the same collection. An update names an item's
/// collection and key only when it names no neighbour; otherwise a reader
/// takes them from the neighbours it names. An item that disagrees with its
/// neighbours is therefore not what the document's own encoding reads back.
pub fn first_misplaced_item<T: ReadTxn>(txn: &T) -> Option<ID> {
    txn.store()
        .blocks
        .iter()
        .flat_map(|(_, blocks)| blocks.iter())
        .filter_map(|block| block.as_item())
        .find(|item| {
            [item.left, item.right]
                .iter()
                .flatten()
                .any(|neighbour| !sits_with(item, neighbour))
        })
        .map(|item| item.id)
}

fn sits_with(item: &Item, neighbour: &Item) -> bool {
    // Only an item under a collection is stored as an item, so anything else
    // is not a neighbour this item sits with.
    let same_collection = matches!(
        (&item.parent, &neighbour.parent),
        (TypePtr::Branch(a), TypePtr::Branch(b)) if a == b
    );
    same_collection && item.parent_sub == neighbour.parent_sub
}

/// Whether some client's later clocks are stored past clocks the document
/// does not hold.
pub fn has_skipped_clocks<T: ReadTxn>(txn: &T) -> bool {
    !txn.store().blocks.skips.is_empty()
}
