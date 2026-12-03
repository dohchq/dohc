import { refusalCode } from "../ipc/errorWords";
import { bridge } from "./bridge";

// An app keeps its icon as `icon` in its folder's dohc.json, beside its
// title. That file is outside the app's approval unless the app lists it as a
// publication input. A missing file is created; an existing one keeps its
// other settings.
export async function writeAppIcon(options: {
  workspaceId: string;
  root: string;
  icon: string | undefined;
}): Promise<void> {
  const { workspaceId, icon } = options;
  const relativePath = options.root === "." ? "dohc.json" : `${options.root}/dohc.json`;
  // The file itself says whether it exists; the Explorer listing can lag a
  // collaborator's new file.
  let read: Awaited<ReturnType<ReturnType<typeof bridge>["readWorkspaceText"]>>;
  try {
    read = await bridge().readWorkspaceText({ workspaceId, relativePath });
  } catch (error) {
    if (refusalCode(error) !== "ENOENT") throw error;
    if (icon === undefined) return;
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath,
      initialText: `${JSON.stringify({ icon }, null, 2)}\n`,
      exclusive: true,
    });
    return;
  }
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
