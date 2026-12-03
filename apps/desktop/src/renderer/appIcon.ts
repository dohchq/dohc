import { bridge } from "./bridge";

// An app keeps its icon as `icon` in its folder's dohc.json, beside its
// title. That file is outside the app's approval, so a new icon never asks
// for the app to be approved again. A missing file is created; an existing
// one keeps its other settings.
export function appConfigPath(root: string): string {
  return root === "." ? "dohc.json" : `${root}/dohc.json`;
}

export async function writeAppIcon(options: {
  workspaceId: string;
  root: string;
  icon: string | undefined;
  configExists: boolean;
}): Promise<void> {
  const { workspaceId, icon } = options;
  const relativePath = appConfigPath(options.root);
  if (!options.configExists) {
    if (icon === undefined) return;
    await bridge().createWorkspaceFile({
      workspaceId,
      relativePath,
      initialText: `${JSON.stringify({ icon }, null, 2)}\n`,
      exclusive: true,
    });
    return;
  }
  const read = await bridge().readWorkspaceText({ workspaceId, relativePath });
  if (read.truncated)
    throw new Error("dohc.json is too large for dohc to change. Add the icon to the file by hand.");
  let config: unknown;
  try {
    config = JSON.parse(read.text);
  } catch {
    throw new Error("dohc.json isn't valid JSON. Fix the file, then try again.");
  }
  if (typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error("dohc.json must hold a JSON object. Fix the file, then try again.");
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
