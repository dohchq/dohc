// Both a desktop run and a connected thread can pick up the same conversation.
export const chatWork =
  "Carry authorized work through on sensible defaults. Answer a question directly without changing the work. For edits, reread the live source, preserve intervening changes and verify what was saved. If changes conflict, show both before overwriting anything. Leave the result editable and link to it.";

export const homePageLinks =
  "Work links are opaque. In a home, even an existing Markdown page returns open: null. Never guess its path or create links to find a match. Use a separately supplied exact path only if authorized. Otherwise ask for the source in the original dohc thread before dependent edits.";

export function chatDecision(form: "argument" | "mcp"): string {
  const fields =
    form === "mcp"
      ? "Set `needsDecision`. Put choices in `options` and tracked files in `attachments`."
      : 'Use --needs-decision. Repeat --option "<choice>" for choices and --attach <path> for tracked files.';
  return [
    "Ask only for a choice the person wants to make or a decision you need. Finish independent work first.",
    "Ask once in the originating dohc chat with the evidence, your recommendation and why.",
    fields,
    "For file comparisons, match each choice to its filename. Keep choices out of the body.",
    "On a resolved question follow `answer in` to the exact reply. Check later replies for corrections. Keep conditions the person did not change. A vote records the original answer. Never infer permission beyond the question.",
    "For a correction, `replying to` can name the answer, the question or their thread root. Match the question and answer by ID within that discussion. If evidence is missing or several questions fit, leave dependent work untouched and ask only what is unclear.",
  ].join(" ");
}
