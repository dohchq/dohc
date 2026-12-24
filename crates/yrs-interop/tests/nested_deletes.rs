use yrs::types::xml::{XmlElementPrelim, XmlFragment, XmlTextPrelim};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, ClientID, Doc, GetString, Map, MapPrelim, OffsetKind, Options, ReadTxn, StateVector, Text,
    Transact, Update, Xml,
};

/// Two paragraphs around a quote, and a map in a map. The quote holds an attribute that was set
/// twice, a list and some text. One of the list's three lines and two of the inner map's three
/// values are deleted already.
fn note(skip_gc: bool) -> Doc {
    let doc = Doc::with_options(Options {
        client_id: ClientID::new(1),
        skip_gc,
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    });
    let body = doc.get_or_insert_xml_fragment("body");
    let values = doc.get_or_insert_map("frontmatter");
    let (list, nested) = {
        let mut txn = doc.transact_mut();
        body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let quote = body.push_back(&mut txn, XmlElementPrelim::empty("quote"));
        quote.insert_attribute(&mut txn, "kind", "note");
        let list = quote.push_back(&mut txn, XmlElementPrelim::empty("list"));
        for words in ["one", "two", "three"] {
            let line = list.push_back(&mut txn, XmlElementPrelim::empty("line"));
            let text = line.push_back(&mut txn, XmlTextPrelim::new(words));
            text.format(&mut txn, 0, 2, [("bold".into(), Any::Bool(true))].into());
        }
        quote.push_back(&mut txn, XmlTextPrelim::new("end"));
        quote.insert_attribute(&mut txn, "kind", "tip");
        body.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let nested = values.insert(&mut txn, "a", MapPrelim::default());
        for key in ["b", "c", "d"] {
            nested.insert(&mut txn, key, 1);
        }
        (list, nested)
    };
    let mut txn = doc.transact_mut();
    list.remove_range(&mut txn, 1, 1);
    nested.remove(&mut txn, "b");
    nested.remove(&mut txn, "c");
    drop(txn);
    doc
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Deletes the quote and the outer map. Returns what that sends, and what the note and a copy that
/// applies it then store.
fn delete_nested(skip_gc: bool) -> (Vec<u8>, [Vec<u8>; 2]) {
    let doc = note(skip_gc);
    let copy = note(skip_gc);
    let body = doc.get_or_insert_xml_fragment("body");
    let values = doc.get_or_insert_map("frontmatter");
    let sent = {
        let mut txn = doc.transact_mut();
        body.remove_range(&mut txn, 1, 1);
        values.remove(&mut txn, "a");
        txn.encode_update_v1()
    };
    copy.transact_mut()
        .apply_update(Update::decode_v1(&sent).expect("the delete decodes"))
        .expect("the delete applies");
    let stored = [&doc, &copy].map(|doc| {
        let body = doc.get_or_insert_xml_fragment("body");
        let txn = doc.transact();
        assert_eq!(
            body.get_string(&txn),
            "<paragraph></paragraph><paragraph></paragraph>"
        );
        txn.encode_state_as_update_v1(&StateVector::default())
    });
    (sent, stored)
}

const SENT: &str = "0001010501010308120e21012401";
const STORED: &str = concat!(
    "011e0100070104626f64790309706172616772617068870100030571756f746528000101046b696e",
    "640177046e6f74650700010103046c6973740700010303046c696e65070001040604000105026f6e",
    "840107016546010604626f6c640474727565c60107010804626f6c64046e756c6c87010403046c69",
    "6e650700010b060400010c02747784010e016f46010d04626f6c640474727565c6010e010f04626f",
    "6c64046e756c6c87010b03046c696e65070001120604000113027468840115037265654601140462",
    "6f6c640474727565c60115011604626f6c64046e756c6c870103060400011b03656e64a801020177",
    "03746970870101030970617261677261706827010b66726f6e746d61747465720161012800012101",
    "62017d01280001210163017d01280001210164017d01010102011f2104",
);
const STORED_WITH_GC: &str = concat!(
    "01070100070104626f6479030970617261677261706881010001000a001487010103097061726167",
    "7261706821010b66726f6e746d61747465720161010003010102011f2104",
);

/// What a delete sends and what the note then stores, down to the byte.
#[test]
fn deleting_nested_items_sends_and_stores_the_pinned_bytes() {
    for (skip_gc, pinned) in [(true, STORED), (false, STORED_WITH_GC)] {
        let (sent, stored) = delete_nested(skip_gc);
        assert_eq!(hex(&sent), SENT, "skip_gc {skip_gc}");
        for stored in stored {
            assert_eq!(hex(&stored), pinned, "skip_gc {skip_gc}");
        }
    }
}
