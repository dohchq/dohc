import type { CanvasShareBody } from "../ipc/canvasShareActions";
import type { ShareCanvasInput, ShareCanvasResult } from "@dohc/workspace-contracts/canvas-share";
import { isCanvasFolder } from "../canvasFolder";
import { listCanvasLayouts } from "../workspaces/roomLayout";
import type { CliWorkspaceContext } from "./cliServer";
import { CliCommandError } from "./socketAdmission";

// The relay's own words, so the CLI refuses before asking it.
export const READ_ONLY_LISTS =
  "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.";

// `dohc share canvas`: the agent names the canvas, the person and the lists.
// The desktop fills in the canvas folder, its Room, its title and each
// list's approved rules, and the relay grants all of it together.
export async function shareCanvas(
  context: CliWorkspaceContext,
  input: ShareCanvasInput,
): Promise<ShareCanvasResult> {
  const { dataset, canvasShares } = context;
  if (context.readOnly || !canvasShares || !dataset)
    throw new CliCommandError("Open the original workspace to share its canvases.");
  const { canvases } = await listCanvasLayouts(context.rootPath);
  const named = input.canvas.toLowerCase();
  const found = canvases.filter(({ folder, layout }) =>
    isCanvasFolder(input.canvas)
      ? folder === input.canvas
      : layout.id === input.canvas || layout.title.toLowerCase() === named,
  );
  if (found.length !== 1)
    throw new CliCommandError(
      `${found.length ? "Several canvases match" : "No canvas matches"} ${input.canvas}. Pass a folder from dohc canvas list.`,
    );
  const { folder, layout } = found[0]!;
  if (!layout.roomId)
    throw new CliCommandError("This canvas has no Room yet. Open it in dohc, then share it.");

  const lists: CanvasShareBody["lists"] = [];
  for (const list of input.lists ?? []) {
    const workspaceId = context.workspaceId;
    let datasetPath: string | null = null;
    for (let after: string | undefined, page = 0; datasetPath === null && page < 20; page++) {
      const listed = await dataset({ action: "list", workspaceId, limit: 100, after }, null);
      if (listed.kind !== "list") break;
      datasetPath =
        listed.datasets.find((each) => each.datasetId === list.datasetId)?.datasetPath ?? null;
      if (!listed.nextCursor) break;
      after = listed.nextCursor;
    }
    const access =
      datasetPath &&
      (await dataset(
        {
          action: "permissions",
          workspaceId,
          datasetPath,
          expectedDatasetId: list.datasetId,
          limit: 1,
        },
        null,
      ));
    if (!access || access.kind !== "permissions" || !access.rules)
      throw new CliCommandError(
        `Only lists you own in this home can come with a canvas. dohc dataset list shows them.`,
      );
    const { actions, revision, revisionSha256 } = access.rules;
    const operationIds =
      list.operationIds ?? actions.filter((each) => each.readOnly).map((each) => each.operationId);
    const chosen = operationIds.map((id) => actions.find((each) => each.operationId === id));
    if (!operationIds.length || chosen.some((each) => !each))
      throw new CliCommandError(
        "A list has no such operation. Choose from its current operations.",
      );
    if (input.level !== "edit" && chosen.some((each) => !each!.readOnly))
      throw new CliCommandError(READ_ONLY_LISTS);
    lists.push({ datasetId: list.datasetId, operationIds, revision, revisionSha256 });
  }
  return canvasShares.create({
    canvasFolder: folder,
    channelWireId: layout.roomId,
    access: input.level,
    subjectName: layout.title,
    lists,
    recipientEmail: input.to,
  });
}
