//! A Sketch's added images on two devices of one person.

use super::*;

const PATH: &str = "board.excalidraw";

struct Device {
    scratch: ScratchDir,
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    id: u64,
}

impl Device {
    async fn open(relay: &FakeRelay, workspace: &str) -> Self {
        let scratch = ScratchDir::new().unwrap();
        let transport = InProcessTransport::new(Arc::new(EngineService::new()));
        let handle = open_uncaptured_workspace(&transport, &scratch, relay, workspace).await;
        let mut device = Self {
            scratch,
            transport,
            handle,
            id: 1,
        };
        seed_main(&device.transport, &device.handle, &mut device.id, workspace).await;
        device
    }

    async fn connect(&mut self, workspace: &str) {
        seed_sync_identity(&self.transport, &self.handle, &mut self.id, workspace).await;
    }

    async fn call(&mut self, method: &str, params: Value) -> Value {
        call(&self.transport, &self.handle, &mut self.id, method, params).await
    }

    async fn open_sketch(&mut self) -> Value {
        self.call(
            "ydoc.open",
            json!({
                "versionId": "main", "path": PATH,
                "contentKind": "scene", "seedFromArtifact": self.scratch.path().join(PATH).exists()
            }),
        )
        .await
    }

    async fn put_image(&mut self, opened: &Value, id: &str, bytes: &[u8]) -> Value {
        let put = self
            .call(
                "ydoc.putSceneAsset",
                json!({
                    "sessionId": opened["sessionId"],
                    "expectedLineageClaimId": opened["lineageClaimId"],
                    "id": id, "mimeType": "image/png", "created": 7,
                    "contentBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
                }),
            )
            .await;
        assert_eq!(put["status"], json!("stored"), "{put}");
        put["asset"].clone()
    }

    async fn show_image(&mut self, opened: &Value, asset: &Value, element: &str) {
        self.call(
            "ydoc.recordUpdate",
            json!({
                "sessionId": opened["sessionId"],
                "expectedLineageClaimId": opened["lineageClaimId"],
                "updateBase64": image_update(asset, element),
            }),
        )
        .await;
    }

    async fn push(&mut self, relay: &FakeRelay, workspace: &str) {
        self.call("sync.push", json!({ "workspaceId": workspace }))
            .await;
        publish_pushed_ops(relay, workspace, &self.scratch);
    }

    async fn pull(&mut self, workspace: &str) {
        pull_materialize_and_commit(&self.transport, &self.handle, &mut self.id, workspace).await;
    }

    fn database(&self) -> Connection {
        Connection::open(engine_db_path(&self.scratch).unwrap()).unwrap()
    }
}

fn image_update(asset: &Value, element: &str) -> String {
    let id = asset["id"].as_str().unwrap();
    let portable = json!({
        "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
        "elements": [{
            "id": element, "type": "image", "version": 1, "versionNonce": 1,
            "isDeleted": false, "index": "a0", "fileId": asset["id"]
        }],
        "appState": {},
        "files": { (id): {
            "id": id, "mimeType": "image/png", "created": 7,
            "dataURL": "data:image/png;base64,AQIDBA=="
        } }
    })
    .to_string();
    let scene = dohc_engine_collab::import_portable_scene(&portable).unwrap();
    let records = std::collections::BTreeMap::from([(id.to_owned(), asset.to_string())]);
    base64::engine::general_purpose::STANDARD.encode(
        dohc_engine_collab::merge_updates(&[
            scene.initial_update,
            dohc_engine_collab::encode_scene_asset_records(&records).unwrap(),
        ])
        .unwrap(),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_image_added_before_connecting_reaches_the_other_device() {
    let workspace = "rpc-scene-image-enrolment";
    let relay = FakeRelay::start(RelayState::default());
    let mut a = Device::open(&relay, workspace).await;
    let opened = a.open_sketch().await;
    let asset = a.put_image(&opened, "picture", &[1, 2, 3, 4]).await;
    a.show_image(&opened, &asset, "image").await;
    a.call("ydoc.settle", json!({ "sessionId": opened["sessionId"] }))
        .await;
    a.call("ydoc.close", json!({ "sessionId": opened["sessionId"] }))
        .await;
    a.connect(workspace).await;
    a.push(&relay, workspace).await;

    let mut b = Device::open(&relay, workspace).await;
    b.connect(workspace).await;
    b.pull(workspace).await;
    assert_eq!(
        std::fs::read(b.scratch.path().join(asset["ref"].as_str().unwrap())).unwrap(),
        [1, 2, 3, 4]
    );
    let shown = b.open_sketch().await;
    assert_eq!(shown["artifactAssets"], json!([asset]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_image_added_on_two_devices_apart_is_one_file() {
    let workspace = "rpc-scene-image-twice";
    let relay = FakeRelay::start(RelayState::default());
    let mut a = Device::open(&relay, workspace).await;
    a.connect(workspace).await;
    // Connected before the sketch exists, so both devices share its history.
    a.push(&relay, workspace).await;
    let on_a = a.open_sketch().await;
    let marker = a.put_image(&on_a, "marker", &[9, 9]).await;
    a.show_image(&on_a, &marker, "first").await;
    a.call("ydoc.settle", json!({ "sessionId": on_a["sessionId"] }))
        .await;
    a.call("ydoc.close", json!({ "sessionId": on_a["sessionId"] }))
        .await;
    a.push(&relay, workspace).await;
    let mut b = Device::open(&relay, workspace).await;
    b.connect(workspace).await;
    b.pull(workspace).await;
    let on_a = a.open_sketch().await;
    let on_b = b.open_sketch().await;

    let from_a = a.put_image(&on_a, "picture", &[1, 2, 3, 4]).await;
    a.show_image(&on_a, &from_a, "from-a").await;
    let from_b = b.put_image(&on_b, "picture", &[1, 2, 3, 4]).await;
    b.show_image(&on_b, &from_b, "from-b").await;
    assert_eq!(from_a["ref"], from_b["ref"]);
    a.push(&relay, workspace).await;
    b.push(&relay, workspace).await;
    a.pull(workspace).await;
    b.pull(workspace).await;

    for device in [&a, &b] {
        let db = device.database();
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM conflicts", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM path_aliases WHERE path=?1",
                [from_a["ref"].as_str().unwrap()],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }
    for (device, opened) in [(&mut a, &on_a), (&mut b, &on_b)] {
        device
            .call("ydoc.evict", json!({ "sessionId": opened["sessionId"] }))
            .await;
        let again = device.open_sketch().await;
        assert!(
            again["artifactAssets"]
                .as_array()
                .unwrap()
                .iter()
                .any(|asset| asset["ref"] == from_a["ref"]),
            "{again}"
        );
    }
}
