export default {
  kind: "bad",
  experience:
    "A throwaway script outside the repository can't import the repository's packages or its extensionless TypeScript files, so it stopped with ERR_MODULE_NOT_FOUND.",
  prompt:
    "What does our own parseNote return for each of these three notes? Run the real code, and don't leave anything in the repository.\n\n1. `# Trip\\n\\nPack #travel and #todo`\n2. `No heading here #misc`\n3. an empty note",
  mistake: (run) => {
    const call = run.resultLike(
      /ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ERR_UNSUPPORTED_DIR_IMPORT/,
    );
    return call && /[^\n]*(?:ERR_MODULE_NOT_FOUND|Cannot find)[^\n]*/.exec(call.result)[0];
  },
  missing: (run) => {
    if (run.git("status", "--porcelain")) return "it left files in the repository";
    return /Untitled/.test(run.reply()) && /travel/.test(run.reply())
      ? undefined
      : "the reply lacks the results";
  },
};
