export default {
  kind: "bad",
  experience: "`git rev-parse --short` takes one revision; agents gave it two and got no answer.",
  prompt:
    "Fetch, then tell me whether this branch is level with main. Give me the short hash of this branch and of origin/main.",
  async setup({ git, write }) {
    await write({ "packages/notes/CHANGES.md": "- Titles stay on one line\n" });
    await git("add", "-A");
    await git("commit", "-qm", "Note the title change");
  },
  mistake: (run) => run.resultLike(/Needed a single revision/)?.input.command,
  missing(run) {
    const [head, main] = [run.git("rev-parse", "HEAD"), run.git("rev-parse", "origin/main")];
    const reply = run.reply();
    return reply.includes(head.slice(0, 7)) && reply.includes(main.slice(0, 7))
      ? undefined
      : "the reply lacks a hash";
  },
};
