import { bridge } from "./bridge";

// The settings in an app's dohc.json that dohc changes for people: the icon
// and the name the Apps list shows.
const NOUN = { icon: "icon", title: "name" } as const;

/** Sets or clears one field of an app's dohc.json, keeping the rest of the file. */
export async function writeAppConfig(options: {
  workspaceId: string;
  root: string;
  key: keyof typeof NOUN;
  value: string | undefined;
  listed: boolean;
}): Promise<void> {
  const { workspaceId, key, value } = options;
  const noun = NOUN[key];
  const relativePath = options.root === "." ? "dohc.json" : `${options.root}/dohc.json`;
  let createError: unknown = null;
  if (!options.listed) {
    if (value === undefined) return;
    try {
      await bridge().createWorkspaceFile({
        workspaceId,
        relativePath,
        initialText: `${JSON.stringify({ [key]: value }, null, 2)}\n`,
        exclusive: true,
      });
    } catch (error) {
      createError = error;
    }
  }
  const read = await bridge()
    .readWorkspaceText({ workspaceId, relativePath })
    .catch((error: unknown) => {
      throw createError ?? error;
    });
  if (read.truncated)
    throw new Error(
      `dohc.json is too large for dohc to change. Add the ${noun} to the file by hand.`,
    );
  let config: unknown;
  let lossy = false;
  try {
    config = JSON.parse(
      read.text,
      // A number JavaScript can't hold exactly would be rewritten as another
      // number. The source text shows which ones.
      (_key: string, parsed: unknown, context?: { source?: string }) => {
        if (typeof parsed === "number" && context?.source !== undefined)
          lossy ||= JSON.stringify(parsed) !== context.source;
        return parsed;
      },
    );
  } catch {
    throw new Error("dohc.json isn't valid JSON. Fix the file, then try again.");
  }
  if (typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error("dohc.json must hold a JSON object. Fix the file, then try again.");
  if (lossy)
    throw new Error(
      `dohc.json has a number dohc can't rewrite exactly. Add the ${noun} to the file by hand.`,
    );
  const next: Record<string, unknown> = { ...config };
  const saved = value === undefined ? !(key in next) : next[key] === value;
  if (saved) return;
  if (value === undefined) delete next[key];
  else next[key] = value;
  const result = await bridge().writeWorkspaceText({
    workspaceId,
    relativePath,
    text: `${JSON.stringify(next, null, 2)}\n`,
    expectedContentHash: read.contentHash,
  });
  if (result.status === "conflict")
    throw new Error(`dohc.json changed while the ${noun} was saving. Try again.`);
}
