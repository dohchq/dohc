#[cfg(unix)]
pub mod materialize;

use dohc_engine_files::{
    CancellationToken, CaptureError, CaptureSink, IngestOutcome, IngestReason, ReconcileRun,
    RetireOutcome, ScanListing, ScanOutcome, Scanner,
};
use dohc_test_scratch::ScratchDir;
use std::path::{Path, PathBuf};

pub struct AcceptAll;

impl CaptureSink for AcceptAll {
    fn ingest(
        &mut self,
        _path: &str,
        size: u64,
        sha256: &str,
        _media_type: &str,
        _reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError> {
        Ok(IngestOutcome::Captured {
            size,
            sha256: sha256.to_owned(),
        })
    }

    fn retire(&mut self, _path: &str) -> Result<RetireOutcome, CaptureError> {
        Ok(RetireOutcome::Retired)
    }
}

pub fn completed_plan(run: ReconcileRun) -> dohc_engine_files::ReconcilePlan {
    match run {
        ReconcileRun::Completed(plan) => *plan,
        other => panic!("expected Completed, got {other:?}"),
    }
}

pub fn scan(scanner: &Scanner, root: &Path) -> ScanListing {
    match scanner
        .scan(root, &CancellationToken::new())
        .expect("scan ok")
    {
        ScanOutcome::Completed(listing) => listing,
        ScanOutcome::Cancelled => panic!("unexpected cancellation"),
    }
}

/// A unique temp directory, removed on `Drop`.
pub struct Scratch {
    inner: ScratchDir,
}

impl Scratch {
    pub fn new() -> Self {
        Scratch {
            inner: ScratchDir::new_named("cal3").expect("create scratch dir"),
        }
    }

    pub fn path(&self) -> &Path {
        self.inner.path()
    }

    fn at(&self, rel: &str) -> PathBuf {
        self.inner
            .join(rel.replace('/', std::path::MAIN_SEPARATOR_STR))
    }

    /// Write a file (creating parents), forward-slash relative path.
    pub fn write(&self, rel: &str, bytes: &[u8]) {
        let path = self.at(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create parents");
        }
        std::fs::write(&path, bytes).expect("write file");
    }

    /// Delete a file at a relative path.
    pub fn remove(&self, rel: &str) {
        let path = self.at(rel);
        std::fs::remove_file(&path).expect("remove file");
    }

    /// Rename a file. Both paths are forward-slash relative.
    pub fn rename(&self, from: &str, to: &str) {
        let from = self.at(from);
        let to = self.at(to);
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent).expect("create parents");
        }
        std::fs::rename(&from, &to).expect("rename file");
    }

    /// The file's current mtime (for reapplying it exactly in the forged-mtime
    /// pin tests).
    pub fn mtime(&self, rel: &str) -> std::time::SystemTime {
        let path = self.at(rel);
        std::fs::metadata(&path)
            .expect("stat file")
            .modified()
            .expect("read mtime")
    }

    /// Set the file's mtime to an exact instant.
    pub fn set_mtime(&self, rel: &str, when: std::time::SystemTime) {
        let path = self.at(rel);
        let file = std::fs::File::options()
            .write(true)
            .open(&path)
            .expect("open for mtime");
        dohc_test_scratch::set_modified(&file, when).expect("set mtime");
    }

    /// Move the file's mtime `seconds` into the past, so a reconcile that runs
    /// immediately afterwards can record the (mtime, hash) pairing without
    /// tripping the racy-write guard (a same-millisecond mtime is never
    /// recorded) — no sleeps needed.
    pub fn age_mtime(&self, rel: &str, seconds: u64) {
        let when = std::time::SystemTime::now() - std::time::Duration::from_secs(seconds);
        self.set_mtime(rel, when);
    }

    /// Best-effort file symlink; returns whether it was created (Windows without
    /// Developer Mode refuses, and the caller skips the symlink-specific
    /// expectation honestly).
    pub fn try_symlink(&self, rel: &str, target: &str) -> bool {
        let link = self.at(rel);
        if let Some(parent) = link.parent() {
            std::fs::create_dir_all(parent).expect("create parents");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, &link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(target, &link).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = target;
            false
        }
    }

    /// Best-effort DIRECTORY symlink `rel` → absolute `target`; returns whether
    /// created (for symlink-cycle tests; skipped gracefully if unavailable).
    pub fn try_symlink_dir(&self, rel: &str, target: &Path) -> bool {
        let link = self.at(rel);
        if let Some(parent) = link.parent() {
            std::fs::create_dir_all(parent).expect("create parents");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, &link).is_ok()
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(target, &link).is_ok()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = target;
            false
        }
    }
}

/// A FAT32 disk image attached under a scratch directory, detached on drop.
#[cfg(target_vendor = "apple")]
pub struct FatVolume {
    pub mount: std::path::PathBuf,
}

#[cfg(target_vendor = "apple")]
impl FatVolume {
    /// `None` when this host cannot create or attach the image.
    pub fn attach(dir: &std::path::Path) -> Option<Self> {
        let image = dir.join("fat.dmg");
        let mount = dir.join("mnt");
        std::fs::create_dir(&mount).ok()?;
        let made = std::process::Command::new("hdiutil")
            .args(["create", "-quiet", "-size", "40m", "-fs", "MS-DOS FAT32"])
            .args(["-volname", "DOHCFAT"])
            .arg(&image)
            .status()
            .ok()?;
        let attached = made.success()
            && std::process::Command::new("hdiutil")
                .args(["attach", "-quiet", "-nobrowse", "-mountpoint"])
                .arg(&mount)
                .arg(&image)
                .status()
                .ok()?
                .success();
        attached.then_some(Self { mount })
    }
}

#[cfg(target_vendor = "apple")]
impl Drop for FatVolume {
    fn drop(&mut self) {
        let _ = std::process::Command::new("hdiutil")
            .args(["detach", "-quiet", "-force"])
            .arg(&self.mount)
            .status();
    }
}
