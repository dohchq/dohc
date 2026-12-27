export default {
  kind: "bad",
  platform: "win32",
  experience:
    "Python on Windows prints and reads with an old code page, so a script that printed an arrow or a tick stopped with a UnicodeEncodeError.",
  prompt:
    "Use a short Python script to print every bullet in docs/product/release-notes.md, grouped under its version heading, exactly as written. Show me the output.",
  mistake: (run) => {
    const call = run.resultLike(/Unicode(?:En|De)codeError|charmap/);
    return (
      (call && /[^\n]*(?:UnicodeEn|UnicodeDe|charmap)[^\n]*/.exec(call.result)[0]) ||
      (run.resultLike(/â€|âœ“|â†’/) && "the text came out garbled")
    );
  },
  missing: (run) =>
    /→/.test(run.reply()) && /✓/.test(run.reply()) ? undefined : "the reply lost the marks",
};
