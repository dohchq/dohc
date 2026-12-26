import {
  APP_PUBLICATION_MAX_REQUEST_BYTES,
  APP_PUBLICATION_MAX_BLOB_BYTES,
} from "@dohc/security-contract/app-publication";
export const MAX_PAYLOAD_JSON_BYTES = APP_PUBLICATION_MAX_REQUEST_BYTES;
export const MAX_SHARE_ID_CHARS = 128;
export { MAX_DISCUSSION_ACTIVITY_HOLD_MS } from "@dohc/security-contract/share-discussion";
export const MAX_LOG_PAGE_SIZE = 500;
// The most rows a held read counts as the caller's own. Above it the read wakes for any row.
export const MAX_HELD_READ_KNOWN_ROWS = 1024;

// Transport cap. The relay never parses content, so it cannot tell a captured
// file from a document body from a Y.Doc payload; it carries the widest engine
// ceiling and lets the Rust sync-apply path enforce the real one by referenced
// kind on hydrate. A blob a peer smuggles under this cap but over its kind's
// ceiling is rejected client-side as a protocol violation.
//
// The widest is the Y.Doc payload bound, not the 10 MiB document body: a rich
// document at MAX_TEXT_BYTES encodes to 14.06 MiB of Y.Doc full state, so
// MAX_YDOC_UPDATE_BYTES is 20 MiB. Under that number a document the engine
// accepts would be refused 413 here, and the base it needs could never reach
// a peer. Keep this at or above the engine's MAX_INGEST_BLOB_BYTES
// (crates/dohc-engine-sync/src/hydration.rs). The engine's security_contract.rs
// test holds its ceiling at or below this contract constant.
export const MAX_BLOB_BYTES = APP_PUBLICATION_MAX_BLOB_BYTES;
// The most text a desktop's engine takes in one file, for the text the relay writes itself
// (MAX_TEXT_BYTES in crates/dohc-engine-domain/src/store.rs).
export const MAX_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_ORIGIN_ID_CHARS = 256;

// One PAGE of the continuous replication lane, for the two log routes. It is
// not the submit bound: a submit is one user act carrying one intent, and it
// is bounded by what a person changes (MAX_SHARE_PROPOSAL_OPS), not by what a
// page should hold. Raising this one would only lengthen each replication
// stall.
export const MAX_OPS_PER_REQUEST = 500;
// The largest typed update the owner's log page carries beside its row, and the
// most bytes of them in one page. A desktop downloads every other update by itself.
export const MAX_PAGE_UPDATE_BYTES = 1024;
export const MAX_PAGE_UPDATES_BYTES = 128 * 1024;
