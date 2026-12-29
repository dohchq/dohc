//! dohc: whether the items a document holds have the lengths their content has.
//!
//! An item's `len` is the number of clocks it holds: UTF-16 units for text.
//! When text is cut inside a surrogate pair, `split_str` rounds the cut to the
//! pair's end while `splice` sets both lengths from the offset, so one half
//! holds a clock more than its content and the other a clock less. The
//! document's clocks then disagree with what it encodes. The block store is
//! crate-private, so this module reads these facts for a caller that must
//! refuse an update that would leave such an item.
//!
//! # Reading only what changed
//!
//! A caller asks around every update, and reading every item each time costs
//! more than applying a typed letter. So once [`item_checks`] has found every
//! stored item sound, the block store notes a clock beside each link written
//! from then on ([`BlockStore::touch`]), and the next call reads only the
//! items that hold a noted clock. Only four things change a stored item's length,
//! content, neighbours, collection or key:
//!
//! - **Storing** an item (`integrate_item`) writes the links between it and
//!   its two neighbours, and notes a clock beside each link.
//! - **Cutting** an item (`ItemPtr::splice`, called by
//!   `BlockStore::split_block` and `Store::materialize`) notes nothing.
//! - **Joining** an item to the next (`ItemPtr::try_squash`) notes nothing.
//! - **Collecting** deleted items (`GCCollector`) stops the notes until every
//!   item has been read again.
//!
//! **Exact.** Storing an inexact item, cutting an item into inexact halves,
//! or storing a block over another ends the notes for good
//! ([`BlockStore::lose_clocks`]), and every call then reads every item.
//! Joining sets the length to the content's. So while notes are kept every
//! stored item is exact, each client's blocks follow one another without
//! overlap, and a noted clock finds one item.
//!
//! **Placed.** An item is misplaced when one of its links joins two items that
//! disagree. Links go both ways and agreement is symmetric, so reading either
//! item finds it. Storing notes the last clock before the item, its first
//! clock, and the first clock after it. Each link it writes is right beside
//! one of them and stays there however the items are cut, and the link a cut
//! adds joins two halves of one collection and key. A joined item holds the clocks of both its parts. If
//! neither part held a noted clock, they agreed with each other, so the item
//! after them disagrees with the joined item only if it disagreed with the
//! second part.
//!
//! Joins run when a transaction commits. The notes are clocks rather than
//! pointers, so they are looked up in what the commit left. Waiting items are
//! few, and all of them are always read.
//!
//! With debug assertions on, every call also reads every item and compares.
use crate::block::{Block, ClientID, Item};
use crate::block_store::BlockStore;
use crate::types::TypePtr;
use crate::{OffsetKind, ReadTxn, ID};

/// Whether a document's items pass the two checks in this module.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ItemChecks {
    /// Whether [`first_inexact_item`] finds none.
    pub exact: bool,
    /// Whether [`first_misplaced_item`] finds none.
    pub placed: bool,
}

/// Whether [`first_inexact_item`] and [`first_misplaced_item`] find an item,
/// reading only the items changed since a call that found none.
pub fn item_checks<T: ReadTxn>(txn: &T) -> ItemChecks {
    let blocks = &txn.store().blocks;
    let mut touched = blocks.take_touched();
    let stored = touched
        .as_mut()
        .and_then(|ids| check_touched(blocks, ids))
        .unwrap_or_else(|| check_all(blocks));
    debug_assert_eq!(stored, check_all(blocks), "a changed item was not noted");
    if stored.exact && stored.placed {
        blocks.restart_touched(touched.unwrap_or_default());
    }
    ItemChecks {
        exact: stored.exact && waiting(txn).all(holds_its_length),
        placed: stored.placed,
    }
}

fn check_all(blocks: &BlockStore) -> ItemChecks {
    let mut found = ItemChecks {
        exact: true,
        placed: true,
    };
    for item in stored(blocks) {
        found.exact = found.exact && holds_its_length(item);
        found.placed = found.placed && sits_with_neighbours(item);
    }
    found
}

/// The checks on a document whose changes were all noted in `ids`, or `None`
/// when one of them is not found.
fn check_touched(blocks: &BlockStore, ids: &mut [ID]) -> Option<ItemChecks> {
    let mut placed = true;
    // In order, so that an item holding many of the clocks is read once.
    ids.sort_unstable();
    let mut read: Option<(ClientID, u32)> = None;
    for id in ids.iter() {
        if read.is_some_and(|(client, end)| client == id.client && id.clock <= end) {
            continue;
        }
        // `find_index` panics past the list's end. A clock there came from a
        // neighbour the store no longer holds.
        let list = blocks.get_client(&id.client)?;
        if id.clock >= list.clock() {
            return None;
        }
        let block = list.get(list.find_index(id.clock)?)?;
        let (start, end) = block.as_ref().clock_range();
        if !(start..=end).contains(&id.clock) {
            return None;
        }
        read = Some((id.client, end));
        placed = placed && block.as_item().is_none_or(sits_with_neighbours);
    }
    // The notes end at the first inexact item.
    Some(ItemChecks {
        exact: true,
        placed,
    })
}

fn stored(blocks: &BlockStore) -> impl Iterator<Item = &Item> {
    blocks
        .iter()
        .flat_map(|(_, blocks)| blocks.iter())
        .filter_map(|block| block.as_item())
}

/// The items still waiting for a block they depend on.
fn waiting<T: ReadTxn>(txn: &T) -> impl Iterator<Item = &Item> {
    txn.store().pending.iter().flat_map(|pending| {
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
    })
}

/// The first item, stored or still waiting for a block it depends on, whose
/// `len` is zero or is not its content's length. `None` for a document whose
/// clocks are what it encodes.
pub fn first_inexact_item<T: ReadTxn>(txn: &T) -> Option<ID> {
    stored(&txn.store().blocks)
        .chain(waiting(txn))
        .find(|item| !holds_its_length(item))
        .map(|item| item.id)
}

/// Item lengths are stored in UTF-16 units whatever offsets the document
/// answers in.
pub(crate) fn holds_its_length(item: &Item) -> bool {
    item.len != 0 && item.len == item.content_len(OffsetKind::Utf16)
}

/// The first stored item that sits beside an item of another collection, or
/// of another key of the same collection. An update names an item's
/// collection and key only when it names no neighbour; otherwise a reader
/// takes them from the neighbours it names. An item that disagrees with its
/// neighbours is therefore not what the document's own encoding reads back.
pub fn first_misplaced_item<T: ReadTxn>(txn: &T) -> Option<ID> {
    stored(&txn.store().blocks)
        .find(|item| !sits_with_neighbours(item))
        .map(|item| item.id)
}

fn sits_with_neighbours(item: &Item) -> bool {
    [item.left, item.right]
        .iter()
        .flatten()
        .all(|neighbour| sits_with(item, neighbour))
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
