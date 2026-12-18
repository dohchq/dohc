use super::*;

#[test]
fn prepared_push_restart_after_upload_before_append_uses_the_durable_cursor() {
    let (_scratch, path, mut store) = fixture_with_files(2);
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    let mut relay = Relay::default();
    loop {
        assert_eq!(step(&mut store, &mut cache, &transport), None);
        let request = transport.take_pending().unwrap();
        if matches!(request, RelayIoRequest::Push(_)) {
            break;
        }
        let response = relay.answer(&request);
        transport.complete(request, Ok(response));
    }
    assert_eq!(relay.uploads.len(), 2);
    assert_eq!(read_pushed_seq(&store, WORKSPACE, ORIGIN).unwrap(), -1);
    drop(transport);
    drop(store);
    let mut store = EngineStore::open(&path, 2500).unwrap();
    assert_eq!(pump_pass(&mut store, &mut relay), (2, false));
    assert_eq!(relay.inventories, 2, "a new push must ask the relay again");
    assert!(relay.uploads.values().all(|count| *count == 1));
    assert_eq!(read_pushed_seq(&store, WORKSPACE, ORIGIN).unwrap(), 1);
}
