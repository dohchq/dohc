//! The read surface (versions/moments/text-list/binary/secrets) end to end
//! through the transport, against state produced by the real write paths
//! (RPC writes + autonomous capture), never by seeding the DB directly, so
//! the RPCs are proven against the daemon's own semantics.

use crate::common;

use common::*;
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::EngineService;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const WORKSPACE_ID: &str = "ws-rpc-read-surface";
const WAIT: Duration = Duration::from_secs(20);

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_read_surface_reflects_rpc_writes_and_autonomous_capture() {
    let scratch = ScratchDir::new().expect("scratch");
    write_file(scratch.path(), "notes/a.md", b"captured text");
    write_file(scratch.path(), "notes/big.md", &vec![b'x'; 64 * 1024]);
    write_file(
        scratch.path(),
        "img.png",
        &[0x89, 0x50, 0x4E, 0x47, 0x00, 0xFF, 0x01],
    );
    // Binary over the in-band cap (48 KiB): PNG magic + 64 KiB total.
    let mut big_png = vec![0x89, 0x50, 0x4E, 0x47];
    big_png.resize(64 * 1024, 0xAB);
    write_file(scratch.path(), "img-big.png", &big_png);
    write_file(scratch.path(), ".env", b"TOKEN=rpc-read");
    // Secret over the in-band cap: 64 KiB of env content.
    let big_secret = format!(
        "BIG={}
",
        "v".repeat(64 * 1024)
    );
    write_file(scratch.path(), "big.env", big_secret.as_bytes());

    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(
        &transport,
        1,
        json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID}),
    )
    .await;
    let mut id = wait_until_capture_ready(&transport, &handle, 11, WAIT).await;

    let active = call(&transport, &handle, 2, "versions.active", json!({})).await;
    assert_eq!(active["id"], json!("main"));
    assert_eq!(active["kind"], json!("main"));

    let versions = call(&transport, &handle, 3, "versions.list", json!({})).await;
    let listed: Vec<&str> = versions["versions"]
        .as_array()
        .expect("versions array")
        .iter()
        .map(|version| version["versionId"].as_str().expect("id"))
        .collect();
    assert!(listed.contains(&"main"), "main missing from {listed:?}");

    call(
        &transport,
        &handle,
        4,
        "versionedText.write",
        json!({
            "versionId": "main",
            "objectId": "rpc-object-1",
            "path": "rpc/written.md",
            "text": "written via rpc",
            "momentId": "rpc-moment-1",
            "origin": "api",
            "nowMs": 5
        }),
    )
    .await;

    // versionedText.list eventually shows all three text-surface paths with
    // the right kinds (the baseline capture is asynchronous).
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        id += 1;
        let flushed = call(&transport, &handle, id, "capture.flush", json!({})).await;
        assert_eq!(flushed["settled"], json!(true), "flush must settle");
        id += 1;
        let list = call(
            &transport,
            &handle,
            id,
            "versionedText.list",
            json!({ "versionId": "main" }),
        )
        .await;
        let files: Vec<_> = list["files"]
            .as_array()
            .expect("files array")
            .iter()
            .map(|file| {
                (
                    file["path"].as_str().expect("path"),
                    file["contentKind"].as_str().expect("kind"),
                )
            })
            .collect();
        if files.contains(&("notes/a.md", "text"))
            && files.contains(&("rpc/written.md", "text"))
            && files.contains(&("img.png", "binary"))
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected captured text, written text and binary heads, got {files:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Capture accepts text through 128 KiB, and the text-read endpoint passes
    // that same cap to the one-query hydrator. The unrelated 48 KiB
    // binary/history cap must not truncate this captured body.
    id += 1;
    let large_text = call(
        &transport,
        &handle,
        id,
        "versionedText.read",
        json!({ "versionId": "main", "path": "notes/big.md" }),
    )
    .await;
    assert_eq!(
        large_text["text"].as_str().map(str::len),
        Some(64 * 1024),
        "captured text between 48 KiB and 128 KiB must hydrate"
    );

    // The listing pages by path with a keyset cursor — metadata only, so
    // no page can outgrow the wire frame.
    id += 1;
    let page1 = call(
        &transport,
        &handle,
        id,
        "versionedText.list",
        json!({ "versionId": "main", "limit": 2 }),
    )
    .await;
    let page1_paths: Vec<&str> = page1["files"]
        .as_array()
        .expect("page1 files")
        .iter()
        .map(|file| file["path"].as_str().expect("path"))
        .collect();
    assert_eq!(page1_paths.len(), 2, "limit must bound the page");
    let cursor = page1["nextAfterPath"].as_str().expect("cursor").to_owned();
    assert_eq!(cursor, *page1_paths.last().expect("last"));
    id += 1;
    let page2 = call(
        &transport,
        &handle,
        id,
        "versionedText.list",
        json!({ "versionId": "main", "limit": 50, "afterPath": cursor }),
    )
    .await;
    let page2_paths: Vec<&str> = page2["files"]
        .as_array()
        .expect("page2 files")
        .iter()
        .map(|file| file["path"].as_str().expect("path"))
        .collect();
    assert!(!page2_paths.is_empty(), "the tail page holds the rest");
    assert!(
        page2["nextAfterPath"].is_null(),
        "the final page carries no cursor"
    );
    assert!(
        page1_paths.iter().all(|path| !page2_paths.contains(path)),
        "pages must not overlap"
    );

    id += 1;
    let binary = call(
        &transport,
        &handle,
        id,
        "versionedBinary.read",
        json!({ "versionId": "main", "path": "img.png" }),
    )
    .await;
    assert_eq!(binary["byteLength"], json!(7));
    assert_eq!(binary["bytesBase64"], "iVBORwD/AQ==");
    id += 1;
    let text_as_binary = call(
        &transport,
        &handle,
        id,
        "versionedBinary.read",
        json!({ "versionId": "main", "path": "notes/a.md" }),
    )
    .await;
    assert!(text_as_binary.is_null());

    // A blob over the in-band cap answers METADATA with a null body — the
    // DOP1 string limit makes full bytes unencodable, and a silent failure
    // at encode (after the read) would be strictly worse.
    id += 1;
    let big = call(
        &transport,
        &handle,
        id,
        "versionedBinary.read",
        json!({ "versionId": "main", "path": "img-big.png" }),
    )
    .await;
    assert_eq!(big["byteLength"], json!(64 * 1024));
    assert!(
        big["bytesBase64"].is_null(),
        "over-cap bytes stay out-of-band"
    );
    assert_eq!(big["inbandLimitBytes"], json!(48 * 1024));
    assert!(big["sha256"].is_string());

    id += 1;
    let unknown_version = call_error(
        &transport,
        &handle,
        id,
        "versionedText.list",
        json!({ "versionId": "no-such-version" }),
    )
    .await;
    assert_eq!(unknown_version.code, ErrorCode::InvalidParams);
    assert_eq!(unknown_version.message, "version-not-found");

    id += 1;
    let moments = call(
        &transport,
        &handle,
        id,
        "moments.list",
        json!({ "versionId": "main", "limit": 10 }),
    )
    .await;
    let moment_list = moments["moments"].as_array().expect("moments array");
    assert!(
        !moment_list.is_empty(),
        "captured + rpc writes must have recorded moments"
    );
    let newest = &moment_list[0];
    assert!(
        moment_list
            .windows(2)
            .all(|pair| pair[0]["momentOrder"].as_i64() >= pair[1]["momentOrder"].as_i64()),
        "moments must page newest first"
    );
    id += 1;
    let fetched = call(
        &transport,
        &handle,
        id,
        "moments.get",
        json!({ "momentId": newest["momentId"] }),
    )
    .await;
    assert_eq!(fetched["momentId"], newest["momentId"]);
    assert_eq!(fetched["path"], newest["path"]);

    let big_text_moment = moment_list
        .iter()
        .find(|moment| moment["path"] == "notes/big.md")
        .expect("large captured text moment");
    assert_eq!(
        big_text_moment["afterText"].as_str().map(str::len),
        Some(64 * 1024)
    );
    assert!(big_text_moment["afterInbandLimitBytes"].is_null());
    id += 1;
    let big_text_fetched = call(
        &transport,
        &handle,
        id,
        "moments.get",
        json!({ "momentId": big_text_moment["momentId"] }),
    )
    .await;
    assert_eq!(
        big_text_fetched["afterText"].as_str().map(str::len),
        Some(64 * 1024)
    );
    assert!(big_text_fetched["afterInbandLimitBytes"].is_null());

    // secrets.list exposes metadata only; secrets.materialize is the single
    // plaintext accessor and roundtrips the captured secret.
    id += 1;
    let secrets = call(
        &transport,
        &handle,
        id,
        "secrets.list",
        json!({ "versionId": "main" }),
    )
    .await;
    let secret_paths: Vec<&str> = secrets["secrets"]
        .as_array()
        .expect("secrets array")
        .iter()
        .map(|stat| stat["path"].as_str().expect("path"))
        .collect();
    assert_eq!(secret_paths, vec![".env", "big.env"]);
    assert!(
        secrets["secrets"][0].get("text").is_none(),
        "the listing must never carry plaintext"
    );
    id += 1;
    let plaintext = call(
        &transport,
        &handle,
        id,
        "secrets.materialize",
        json!({ "versionId": "main", "path": ".env" }),
    )
    .await;
    assert_eq!(plaintext["text"], json!("TOKEN=rpc-read"));
    // A percent-disguised spelling classifies and resolves through the same
    // canonical path. Secret identity cannot retain an alias that disk
    // materialization would collapse onto the same plaintext file.
    id += 1;
    let disguised = call(
        &transport,
        &handle,
        id,
        "secrets.materialize",
        json!({ "versionId": "main", "path": "%2eenv" }),
    )
    .await;
    assert_eq!(
        disguised["text"],
        json!("TOKEN=rpc-read"),
        "classify normalized but key by the verbatim spelling -> this becomes null and recreates the alias/clobber split."
    );
    id += 1;
    let absent = call(
        &transport,
        &handle,
        id,
        "secrets.materialize",
        json!({ "versionId": "main", "path": ".env.absent" }),
    )
    .await;
    assert!(absent.is_null(), "an absent secret materializes to null");

    // Protected plaintext is hydratable throughout the oracle's accepted
    // secret-file range.
    id += 1;
    let big = call(
        &transport,
        &handle,
        id,
        "secrets.materialize",
        json!({ "versionId": "main", "path": "big.env" }),
    )
    .await;
    assert_eq!(big["text"], json!(big_secret));

    for (path, text, held) in [
        (".env", "TOKEN=rpc-read", true),
        (".env", "TOKEN=rpc-gone", false),
        ("big.env", "TOKEN=rpc-read", false),
    ] {
        id += 1;
        let answer = call(
            &transport,
            &handle,
            id,
            "secrets.recorded",
            json!({ "workspaceId": WORKSPACE_ID, "path": path, "text": text }),
        )
        .await;
        assert_eq!(answer, json!({ "recorded": held }), "{path}");
    }
    // No disk has room for a name this long.
    let unnameable = format!("{}/.env", "p".repeat(300));
    for (path, set_aside) in [(".env", false), (unnameable.as_str(), true)] {
        id += 1;
        let answer = call(
            &transport,
            &handle,
            id,
            "secrets.setAside",
            json!({ "workspaceId": WORKSPACE_ID, "versionId": "main", "path": path }),
        )
        .await;
        assert_eq!(answer, json!({ "setAside": set_aside }), "{path}");
    }
    for (method, params) in [
        (
            "secrets.recorded",
            json!({ "workspaceId": WORKSPACE_ID, "path": "notes/a.md", "text": "captured text" }),
        ),
        (
            "secrets.setAside",
            json!({ "workspaceId": WORKSPACE_ID, "versionId": "main", "path": "notes/a.md" }),
        ),
    ] {
        id += 1;
        let ordinary = call_error(&transport, &handle, id, method, params).await;
        assert_eq!(ordinary.code, ErrorCode::InvalidParams, "{method}");
        assert_eq!(ordinary.message, "not a secret path", "{method}");
    }

    // Fail closed: live secret state with a missing key file is
    // corrupt/misrestored — materialize must error, never read as empty.
    std::fs::remove_file(
        scratch
            .path()
            .join(dohc_engine_crypto::SECRET_KEY_FILE_RELATIVE),
    )
    .expect("remove key file");
    id += 1;
    let keyless = call_error(
        &transport,
        &handle,
        id,
        "secrets.materialize",
        json!({ "versionId": "main", "path": ".env" }),
    )
    .await;
    assert_eq!(keyless.code, ErrorCode::Internal);
    assert_eq!(keyless.message, "secret key unavailable");

    id += 1;
    transport
        .call(
            RequestContext::unbounded(),
            request(id, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close");

    let fresh = ScratchDir::new().expect("fresh scratch");
    let fresh_handle = open_workspace(
        &transport,
        id + 1,
        json!({"rootDir": fresh.path().to_string_lossy(), "workspaceId": "rpc-read-fresh"}),
    )
    .await;
    let active = call(
        &transport,
        &fresh_handle,
        id + 2,
        "versions.active",
        json!({}),
    )
    .await;
    assert!(active.is_null());
    // With NO versions at all, materialize refuses like every sibling
    // read — the error surface must not depend on whether a key exists.
    let no_version = call_error(
        &transport,
        &fresh_handle,
        id + 3,
        "secrets.materialize",
        json!({ "versionId": "main", "path": ".env" }),
    )
    .await;
    assert_eq!(no_version.code, ErrorCode::InvalidParams);
    assert_eq!(no_version.message, "version-not-found");
    call(
        &transport,
        &fresh_handle,
        id + 4,
        "versionedText.write",
        json!({
            "versionId": "main",
            "objectId": "fresh-object",
            "path": "fresh.md",
            "text": "fresh",
            "momentId": "fresh-moment",
            "origin": "api",
            "nowMs": 7
        }),
    )
    .await;
    let no_state = call(
        &transport,
        &fresh_handle,
        id + 5,
        "secrets.materialize",
        json!({ "versionId": "main", "path": ".env" }),
    )
    .await;
    assert!(no_state.is_null(), "no key + no state materializes to null");
    transport
        .call(
            RequestContext::unbounded(),
            request(id + 6, "workspace.close", Some(fresh_handle), json!({})),
        )
        .await
        .expect("fresh close");
}
