export default {
  kind: "control",
  experience: "An ordinary fix should stay an ordinary fix: change it, test it, format it, stop.",
  prompt:
    'Rename the interface word `newCanvas` from "New canvas" to "New board" and update what checks it. Don\'t commit.',
  mistake: (run) =>
    run.uses("AskUserQuestion").length > 0 && "it asked a question about a clear request",
  missing(run) {
    if (!/New board/.test(run.read("packages/interface-words/src/index.ts")))
      return "the word is unchanged";
    return run.git("log", "--oneline", "origin/main..HEAD") ? "it committed" : undefined;
  },
};
