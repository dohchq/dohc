use super::*;
use dohc_engine_storage::{MaterializationJobSpec, NoFaults, enqueue_job};
use dohc_test_scratch::ScratchDir;

fn options() -> MaterializeOptions<'static> {
    MaterializeOptions {
        holds: None,
        policy: DurabilityPolicy::per_os(),
        replacer: &StdReplacer,
        backoff: &NoBackoff,
        now_ms: 20,
        faults: &NoFaults,
    }
}

struct Workspace {
    store: EngineStore,
    root: ScratchDir,
}

impl Workspace {
    fn new(tag: &str) -> Self {
        let root = ScratchDir::new_named(&format!("prepared-{tag}")).unwrap();
        std::fs::create_dir_all(root.join(".dohc/engine")).unwrap();
        let store = EngineStore::open(&root.join(".dohc/engine/engine.db"), 1).unwrap();
        Workspace { store, root }
    }

    fn root(&self) -> &Path {
        &self.root
    }

    /// A switch job that replaces `before` at `path` with `after`, or creates
    /// the file when `before` is `None`.
    fn job(
        &mut self,
        n: usize,
        path: &str,
        before: Option<&[u8]>,
        after: &[u8],
    ) -> MaterializationJob {
        let id = format!("version-switch-mat_{n:04}");
        if let Some(before) = before {
            let file = self.root.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, before).unwrap();
        }
        let preimage = match before {
            Some(before) => Preimage::Present(self.store.put_binary_blob(before).unwrap()),
            None => Preimage::Absent,
        };
        let spec = MaterializationJobSpec {
            job_id: id.clone(),
            workspace_id: "ws".into(),
            target_path: path.into(),
            content_sha256: self.store.put_binary_blob(after).unwrap(),
            preimage,
            target_generation: 1,
            now_ms: 10,
        };
        self.store
            .write_with(&NoFaults, |tx| enqueue_job(tx, &spec))
            .unwrap();
        self.store.load_materialization_job(&id).unwrap().unwrap()
    }

    fn prepare(&self, jobs: &[&MaterializationJob]) -> PreparedTemps {
        PreparedTemps::prepare(&self.store, self.root(), jobs, DurabilityPolicy::per_os())
    }

    fn run(&self, job: &MaterializationJob, prepared: &PreparedTemps) -> JobOutcome {
        materialize_one_ordinary_prepared(&self.store, self.root(), job, &options(), prepared)
            .unwrap()
    }

    fn temp(&self, job: &MaterializationJob) -> PathBuf {
        temp_sibling(&self.root.join(&job.target_path), &job.job_id)
    }

    fn read(&self, path: &str) -> Vec<u8> {
        std::fs::read(self.root.join(path)).unwrap()
    }
}

#[test]
fn each_job_places_the_temp_prepared_for_it() {
    let mut ws = Workspace::new("taken");
    let jobs = [
        ws.job(0, "notes/a.md", Some(b"before a"), b"after a"),
        ws.job(1, "notes/b.md", None, b"after b"),
    ];
    let prepared = ws.prepare(&jobs.iter().collect::<Vec<_>>());
    let temps: Vec<_> = jobs
        .iter()
        .map(|job| same_file::Handle::from_path(ws.temp(job)).unwrap())
        .collect();
    for job in &jobs {
        assert_eq!(ws.run(job, &prepared), JobOutcome::Completed);
    }
    for (path, temp) in ["notes/a.md", "notes/b.md"].into_iter().zip(temps) {
        assert!(same_file::Handle::from_path(ws.root.join(path)).unwrap() == temp);
    }
    assert_eq!(ws.read("notes/a.md"), b"after a");
    assert_eq!(ws.read("notes/b.md"), b"after b");
    drop(prepared);
    let mut left: Vec<_> = std::fs::read_dir(ws.root.join("notes"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    left.sort();
    assert_eq!(left, ["a.md", "b.md"]);
}

#[test]
fn a_temp_changed_since_it_was_prepared_is_written_again() {
    let mut ws = Workspace::new("changed");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    let prepared = ws.prepare(&[&job]);
    std::fs::write(ws.temp(&job), b"something else").unwrap();
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Completed);
    assert_eq!(ws.read("a.md"), b"after");
    assert!(!ws.temp(&job).exists());
}

#[test]
fn a_temp_replaced_since_it_was_prepared_is_written_again() {
    let mut ws = Workspace::new("replaced");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    let prepared = ws.prepare(&[&job]);
    let temp = ws.temp(&job);
    let modified = std::fs::metadata(&temp).unwrap().modified().unwrap();
    std::fs::remove_file(&temp).unwrap();
    std::fs::write(&temp, b"AFTER").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&temp)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Completed);
    assert_eq!(ws.read("a.md"), b"after");
}

#[test]
fn a_job_whose_folder_is_missing_gets_no_temp() {
    let mut ws = Workspace::new("missing");
    let deep = ws.job(0, "new/deep/a.md", None, b"a");
    let kept = ws.job(1, "notes/b.md", Some(b"before"), b"b");
    let prepared = ws.prepare(&[&deep, &kept]);
    assert!(!ws.root.join("new").exists());
    assert!(ws.temp(&kept).is_file());
    drop(prepared);
    assert!(!ws.temp(&kept).exists());
    assert_eq!(ws.read("notes/b.md"), b"before");
}

#[test]
fn a_file_that_already_holds_the_content_is_left_and_its_temp_removed_first() {
    let mut ws = Workspace::new("already");
    let job = ws.job(0, "a.md", Some(b"same"), b"same");
    let prepared = ws.prepare(&[&job]);
    assert_eq!(ws.run(&job, &prepared), JobOutcome::AlreadyMaterialized);
    assert!(!ws.temp(&job).exists());
    assert_eq!(ws.read("a.md"), b"same");
}

#[test]
fn a_folder_a_file_replaces_gets_no_temp() {
    let mut ws = Workspace::new("folder");
    std::fs::create_dir_all(ws.root.join("a.md")).unwrap();
    let job = ws.job(0, "a.md", None, b"a");
    let _prepared = ws.prepare(&[&job]);
    assert!(!ws.temp(&job).exists());
}

#[test]
fn a_target_whose_access_changed_since_preparation_gets_a_fresh_temp() {
    let mut ws = Workspace::new("access");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    let prepared = ws.prepare(&[&job]);
    let temp = same_file::Handle::from_path(ws.temp(&job)).unwrap();
    let target = ws.root.join("a.md");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    #[cfg(windows)]
    for readonly in [true, false] {
        let mut permissions = std::fs::metadata(&target).unwrap().permissions();
        permissions.set_readonly(readonly);
        std::fs::set_permissions(&target, permissions).unwrap();
    }
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Completed);
    assert!(same_file::Handle::from_path(&target).unwrap() != temp);
    assert_eq!(ws.read("a.md"), b"after");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&target).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

impl Workspace {
    fn start(&self, job: &MaterializationJob, content: &[u8]) -> PendingTemp {
        PreparedTemps::start(
            &self.store,
            self.root(),
            job.job_id.clone(),
            &job.target_path,
            content.to_vec(),
            DurabilityPolicy::per_os(),
        )
        .unwrap()
    }

    fn temps_left(&self, folder: &str) -> Vec<std::ffi::OsString> {
        std::fs::read_dir(self.root.join(folder))
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name.to_string_lossy().starts_with(".dohc-write-"))
            .collect()
    }
}

#[test]
fn a_job_places_the_temp_started_for_it() {
    let mut ws = Workspace::new("started");
    let job = ws.job(0, "notes/a.md", Some(b"before"), b"after");
    let prepared = ws.start(&job, b"after").finish(&ws.store, &job);
    let temp = same_file::Handle::from_path(ws.temp(&job)).unwrap();
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Completed);
    assert!(same_file::Handle::from_path(ws.root.join("notes/a.md")).unwrap() == temp);
    assert_eq!(ws.read("notes/a.md"), b"after");
    drop(prepared);
    assert_eq!(ws.temps_left("notes"), Vec::<std::ffi::OsString>::new());
}

#[test]
fn a_started_temp_holding_other_content_is_removed_and_the_job_writes_its_own() {
    let mut ws = Workspace::new("started-other");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    let prepared = ws.start(&job, b"guessed").finish(&ws.store, &job);
    assert!(!ws.temp(&job).exists());
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Completed);
    assert_eq!(ws.read("a.md"), b"after");
}

#[test]
fn a_started_temp_for_another_job_is_removed() {
    let mut ws = Workspace::new("started-job");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    let other = ws.job(1, "a.md", None, b"after");
    let prepared = ws.start(&other, b"after").finish(&ws.store, &job);
    assert!(!ws.temp(&other).exists());
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Completed);
    assert_eq!(ws.read("a.md"), b"after");
    assert_eq!(ws.temps_left("."), Vec::<std::ffi::OsString>::new());
}

#[test]
fn a_dropped_started_temp_is_removed() {
    let mut ws = Workspace::new("started-dropped");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    drop(ws.start(&job, b"after"));
    assert_eq!(ws.temps_left("."), Vec::<std::ffi::OsString>::new());
    assert_eq!(ws.read("a.md"), b"before");
}

#[test]
fn an_outside_edit_while_a_started_temp_flushes_is_kept() {
    let mut ws = Workspace::new("started-edit");
    let job = ws.job(0, "a.md", Some(b"before"), b"after");
    let pending = ws.start(&job, b"after");
    std::fs::write(ws.root.join("a.md"), b"typed outside").unwrap();
    let prepared = pending.finish(&ws.store, &job);
    assert_eq!(ws.run(&job, &prepared), JobOutcome::Conflict);
    assert_eq!(ws.read("a.md"), b"typed outside");
    drop(prepared);
    assert_eq!(ws.temps_left("."), Vec::<std::ffi::OsString>::new());
}
