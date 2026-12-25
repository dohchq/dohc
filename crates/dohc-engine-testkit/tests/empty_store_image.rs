use std::path::PathBuf;

use dohc_engine_testkit::{EMPTY_STORE_IMAGE_ENV, write_empty_store_image};

#[test]
#[ignore = "runner invokes this once before the test processes start"]
fn prepare_empty_store_image() {
    let path = PathBuf::from(std::env::var_os(EMPTY_STORE_IMAGE_ENV).expect("schema image output"));
    write_empty_store_image(&path);
}
