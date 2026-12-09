// Lets go of the least recently shown app tabs past `cap`. An app on screen
// is never let go, so a window showing more apps than `cap` keeps them all.
// Both lists keep their order: a kept app's page never moves in the DOM,
// because Electron reloads a <webview> whose element moves.
export function evictKeptAppTabs(
  kept: readonly string[],
  order: readonly string[],
  visible: ReadonlySet<string>,
  cap: number,
): { kept: string[]; order: string[] } {
  let nextKept = [...kept];
  let nextOrder = [...order];
  while (nextKept.length > cap) {
    const victim = nextOrder.find((path) => !visible.has(path));
    if (!victim) break;
    nextOrder = nextOrder.filter((path) => path !== victim);
    nextKept = nextKept.filter((path) => path !== victim);
  }
  return { kept: nextKept, order: nextOrder };
}
