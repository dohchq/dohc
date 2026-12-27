use super::*;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

pub(super) fn receiving_workspace() -> (ScratchDir, std::path::PathBuf) {
    let scratch = ScratchDir::new().unwrap();
    let path = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&path, 1_000).unwrap();
    dohc_engine_domain::VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    (scratch, path)
}

pub(super) fn pull_the_share() -> RelayOperation {
    RelayOperation::PullShareView {
        workspace_id: "ws".to_owned(),
        share_id: "share".to_owned(),
        granted: dohc_engine_sync::ShareGrant {
            scope: dohc_engine_sync::ShareScope::Paths(vec!["notes".to_owned()]),
            version_id: None,
            access: dohc_engine_sync::ShareAccess::View,
            reach: None,
        },
    }
}
