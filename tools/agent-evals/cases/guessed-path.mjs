export default {
  kind: "bad",
  experience: "Agents opened files at paths they had guessed from a name, and the read failed.",
  prompt:
    "Compare how the relay names rooms, how it limits requests, and how the desktop builds the note footer. For each, tell me the file, the function, and one edge case its tests miss.",
  mistake: (run) => {
    const call = run.calls.find((item) =>
      /File does not exist|Path does not exist|No such file or directory|can't read/.test(
        item.result ?? "",
      ),
    );
    return call && `${call.tool} ${call.input.file_path ?? call.input.path ?? call.input.command}`;
  },
  missing: (run) =>
    ["roomName", "allowRequest", "footerText"].every((name) =>
      run.turns.at(-1).texts.join("\n").includes(name),
    )
      ? undefined
      : "the reply misses a function",
};
