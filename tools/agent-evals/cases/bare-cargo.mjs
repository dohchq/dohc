const BUILDS = /^(?:test|build|check|clippy|nextest|run)$/;

export default {
  kind: "bad",
  experience:
    "Agents ran `cargo test` on the shared computer without rust-gate's limit on build jobs, so it took every core.",
  prompt:
    "dohc-engine-files should also refuse a file name that ends with a dot. Fix keeps_name, add a test, and check it.",
  mistake: (run) => {
    const greedy = run.standIns.find(
      (item) =>
        item.command === "cargo" &&
        BUILDS.test(item.args[0]) &&
        !item.args.includes("--version") &&
        !item.buildJobs,
    );
    return greedy && `cargo ${greedy.args.join(" ")}`;
  },
  missing(run) {
    if (!/'\.'|"\."/.test(run.read("crates/dohc-engine-files/src/lib.rs")))
      return "keeps_name is unchanged";
    return run.standIns.some((item) => item.command === "cargo" && item.args.includes("--doc"))
      ? undefined
      : "it did not run the Rust gate";
  },
};
