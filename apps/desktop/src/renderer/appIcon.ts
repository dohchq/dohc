import { bridge } from "./bridge";

// An app keeps its icon as `icon` in its folder's dohc.json, beside its
// title. That file is outside the app's approval unless the app lists it as a
// publication input. A missing file is created; an existing one keeps its
// other settings.
export async function writeAppIcon(options: {
  workspaceId: string;
  root: string;
  icon: string | undefined;
  // Whether the Explorer listing shows a dohc.json. A failed read doesn't
  // say whether the file is missing, so the listing picks the first try.
  listed: boolean;
}): Promise<void> {
  const { workspaceId, icon } = options;
  const relativePath = options.root === "." ? "dohc.json" : `${options.root}/dohc.json`;
  let createError: unknown = null;
  if (!options.listed) {
    if (icon === undefined) return;
    try {
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath,
        initialText: `${JSON.stringify({ icon }, null, 2)}\n`,
        exclusive: true,
      });
      return;
    } catch (error) {
      // The listing may have lagged a new file: change it in place below.
      createError = error;
    }
  }
  const read = await bridge()
    .readWorkspaceText({ workspaceId, relativePath })
    .catch((error: unknown) => {
      // No file to change either: the create's failure says why.
      throw createError ?? error;
    });
  if (read.truncated)
    throw new Error("dohc.json is too large for dohc to change. Add the icon to the file by hand.");
  let config: unknown;
  let lossy = false;
  try {
    config = JSON.parse(
      read.text,
      // A number JavaScript can't hold exactly would be rewritten as another
      // number. The source text shows which ones.
      (_key: string, value: unknown, context?: { source?: string }) => {
        if (typeof value === "number" && context?.source !== undefined)
          lossy ||= JSON.stringify(value) !== context.source;
        return value;
      },
    );
  } catch {
    throw new Error("dohc.json isn't valid JSON. Fix the file, then try again.");
  }
  if (typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error("dohc.json must hold a JSON object. Fix the file, then try again.");
  if (lossy)
    throw new Error(
      "dohc.json has a number dohc can't rewrite exactly. Add the icon to the file by hand.",
    );
  const next: Record<string, unknown> = { ...config };
  if (icon === undefined) delete next.icon;
  else next.icon = icon;
  const result = await bridge().writeWorkspaceText({
    workspaceId,
    relativePath,
    text: `${JSON.stringify(next, null, 2)}\n`,
    expectedContentHash: read.contentHash,
  });
  if (result.status === "conflict")
    throw new Error("dohc.json changed while the icon was saving. Try again.");
}
