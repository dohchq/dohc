//! Requests the supervisor answers at their deadline or cancel. Each handler
//! here only reads its workspace's store, except that `search.queryPage` may
//! build the index it reads, which no caller waits for. A read left off this list still
//! answers, only after its workspace's actor turns. A write on it would answer
//! before its work lands, so list a method only after reading its handler.

const READS: &[&str] = &[
    "conflicts.list",
    "moments.get",
    "moments.list",
    "search.queryPage",
    "sync.ordinary.publicationState",
    "versionedText.list",
    "versionedText.orderFileSteps",
    "versions.active",
    "versions.compareFiles",
    "versions.list",
];

pub(crate) fn reads_only(method: &str) -> bool {
    READS.contains(&method)
}
