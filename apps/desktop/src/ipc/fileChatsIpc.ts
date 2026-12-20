import { isWorkspaceUpdatingRefusal } from "@dohc/workspace-engine-client";
import type { z } from "zod";

const WORKSPACE_UPDATING = { status: "refused", code: "workspace-updating" } as const;

// Keep the daemon refusal typed until this boundary. Electron preserves the
// returned code, while it would reduce a rejected invoke to message-only Error.
export async function fileChatsReadForIpc<Response extends z.ZodType>(
  response: Response,
  read: () => Promise<z.input<Response>>,
): Promise<z.output<Response>> {
  try {
    return response.parse(await read());
  } catch (error) {
    if (isWorkspaceUpdatingRefusal(error)) return response.parse(WORKSPACE_UPDATING);
    throw error;
  }
}
