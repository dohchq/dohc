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
  const { canvases, unreadable } = await listCanvasLayouts(context.rootPath);
  const byFolder = isCanvasFolder(input.canvas);
  if (unreadable.length && !byFolder)
    throw new CliCommandError(
      "Could not inspect all canvases in this workspace. Pass the exact canvas folder.",
    );
  const named = input.canvas.toLowerCase();
  const found = canvases.filter(({ folder, layout }) =>
    byFolder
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
  const paths = await listPaths(context, dataset, input.lists ?? []);
  for (const list of input.lists ?? []) {
    const access = await dataset(
      {
        action: "permissions",
        workspaceId: context.workspaceId,
        datasetPath: paths.get(list.datasetId)!,
        expectedDatasetId: list.datasetId,
        limit: 1,
      },
      null,
    );
    if (access.kind === "refused") throw new CliCommandError(access.message);
    if (access.kind !== "permissions" || !access.rules)
      throw new CliCommandError(
        `${list.datasetId} has no approved rules yet, so it can't come with a canvas. Approve its rules, then share it.`,
      );
    const { actions, revision, revisionSha256 } = access.rules;
    const operationIds =
      list.operationIds ?? actions.filter((each) => each.readOnly).map((each) => each.operationId);
    if (!operationIds.length)
      throw new CliCommandError(
        `${list.datasetId} has no read operations to share. Name the operations it should bring, and share at Edit if any of them change it.`,
      );
    // The relay refuses an operation the list doesn't offer, an owner-only
    // one, or a webhook's, in its own words.
    const writes = operationIds.some(
      (id) => actions.find((each) => each.operationId === id)?.readOnly === false,
    );
    if (input.level !== "edit" && writes) throw new CliCommandError(READ_ONLY_LISTS);
    lists.push({ datasetId: list.datasetId, operationIds, revision, revisionSha256 });
  }
  // The relay names a folder that holds no list, or isn't this home's to share.
  const collections = [
    ...new Set((input.collections ?? []).map((path) => path.replace(/\/+$/, ""))),
  ];
  const shared = await canvasShares.create({
    canvasFolder: folder,
    channelWireId: layout.roomId,
    access: input.level,
    subjectName: layout.title,
    lists,
    ...(collections.length ? { collections } : {}),
    recipientEmail: input.to,
  });
  return { canvas: { folder, title: layout.title }, ...shared };
}

const LIST_PAGE = 100;
const LIST_PAGES = 20;

// Each named list's path, from one pass over this home's lists.
async function listPaths(
  context: CliWorkspaceContext,
  dataset: NonNullable<CliWorkspaceContext["dataset"]>,
  lists: NonNullable<ShareCanvasInput["lists"]>,
): Promise<Map<string, string>> {
  const wanted = new Set(lists.map((list) => list.datasetId));
  if (wanted.size !== lists.length) throw new CliCommandError("Name each list once.");
  const paths = new Map<string, string>();
  let after: string | undefined;
  let checked = 0;
  for (let page = 0; wanted.size > paths.size; page++) {
    if (page === LIST_PAGES)
      throw new CliCommandError(
        `A share looks through at most ${LIST_PAGES * LIST_PAGE} lists. dohc checked ${checked} lists without finding ${[...wanted].filter((id) => !paths.has(id)).join(", ")}.`,
      );
    const listed = await dataset(
      { action: "list", workspaceId: context.workspaceId, limit: LIST_PAGE, after },
      null,
    );
    if (listed.kind === "collections-refused") throw new CliCommandError(listed.refusal.words);
    if (listed.kind !== "list") throw new CliCommandError("dohc could not list this home's lists.");
    checked += listed.datasets.length;
    for (const each of listed.datasets)
      if (wanted.has(each.datasetId) && each.datasetPath)
        paths.set(each.datasetId, each.datasetPath);
    if (!listed.nextCursor) break;
    after = listed.nextCursor;
  }
  const missing = [...wanted].filter((id) => !paths.has(id));
  if (missing.length)
    throw new CliCommandError(
      `No list ${missing.join(", ")} in this home. dohc dataset list shows its lists.`,
    );
  return paths;
}
