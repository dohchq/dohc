// What a share of `shared` says when new notes it covers have no file on the
// server yet. Each note's first file is sent after its open editor's next
// edit, or once the editor is left, so until then a link to it shows no file.
// Null when none.
export function notSentWords(
  shared: readonly string[],
  notSent: readonly string[],
): { state: string; next: string } | null {
  const notes = notSent.filter((path) =>
    shared.some((root) => path === root || path.startsWith(`${root}/`)),
  );
  if (notes.length === 0) return null;
  if (notes.length === 1)
    return {
      state:
        shared.length === 1 && shared[0] === notes[0]
          ? "This note has not been sent yet."
          : "1 open note has not been sent yet.",
      next: "It is sent when you next edit it or leave it.",
    };
  return {
    state: `${notes.length} open notes have not been sent yet.`,
    next: "They are sent when you next edit them or leave them.",
  };
}
