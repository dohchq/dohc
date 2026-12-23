import { jsonResponse, readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import { LIVE_MARKDOWN_MAX_BYTES } from "@dohc/live-session-contract/limits";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { canvasFolder, inkPath, Layout, workReferences } from "@dohc/workspace-contracts/canvas";
import {
  MAX_BROWSER_CANVAS_WIDGETS,
  MAX_BROWSER_CANVASES,
  MAX_BROWSER_LAYOUT_BYTES,
  BrowserCanvasDestination,
  type BrowserCanvases,
  type BrowserCanvasSummary,
} from "@dohc/workspace-contracts/canvas-view";
import type { WorkTarget } from "@dohc/workspace-engine-client/daemon";
import type { RelayDatasetHost } from "./datasetHost";
import { notFound, relayError } from "./errors";
import { browserAppUrl, browserPublication, MAX_APP_PAGES } from "./namedAppsRoute";
import { admitBrowserCaller } from "./namedCollectionsRoute";
import type { PhoneCollections } from "./phoneCollections";
import { hasDatasetAncestor } from "./phoneDocumentCollections";
import { parseWorkspaceId } from "./requestInputs";
import { fileSideOf } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";
import {
  channelFolder,
  currentLayoutFiles,
  currentMainFile,
  workTargets,
} from "./storage/browserCanvases";
import type { StorageContext } from "./storage/context";
import { workspaceAppPage } from "./storage/memberApps";
import { workspaceGroupReachable } from "./workspaceReach";

export const NAMED_CANVASES_PATH = "/sync/live/named-canvases";

const MAX_REQUEST_BYTES = 4096;
const COLLECTION_FILE = "/collection.yaml";
const APP_MARKERS = ["app.publish.json", "index.html"];
const unavailable = { kind: "unavailable" } as const;
const LayoutFace = Layout.pick({ id: true, title: true, deleted: true, roomId: true }).strip();
type LayoutFile = NonNullable<ReturnType<typeof currentLayoutFiles>>[number];

/**
 * Opens one canvas for a signed-in browser whose account owns the workspace: the
 * home's canvases, the chosen one's layout, and where each widget on it opens.
 * share-web forwards the account cookie with its Origin and the exchange key.
 */
export function createNamedCanvasesRoute(options: {
  storage: SyncRelayStorage;
  datasetHost: Pick<RelayDatasetHost, "servedPublication"> | undefined;
  collections: Pick<PhoneCollections, "canvasTable">;
  resolveAccountSession: ResolveAccountSession;
  publicOrigin: string;
  hasExchangeKey(request: Request): boolean;
  limiter: TokenBucketLimiter;
  nowMs(): number;
}) {
  const { storage, datasetHost, collections } = options;
  const context = storage as StorageContext;
  return async (request: Request): Promise<Response> => {
    const { caller, session } = await admitBrowserCaller(request, options, true);
    const { userId } = caller;
    const { workspaceId, canvasId } = parseInput(
      await readBoundedJson(request, MAX_REQUEST_BYTES, request.signal).catch(() => {
        throw notFound();
      }),
    );
    const current = await session();
    if (
      current.sessionId !== caller.sessionId ||
      current.userId !== userId ||
      current.clientKind !== "browser"
    )
      throw notFound();
    // Nothing below waits, so standing, the layout, its cursor and where each widget opens are all of one moment.
    return jsonResponse(storage.readShareTx(answer), 200, {
      "cache-control": "private, no-store",
    });

    function answer(): BrowserCanvases {
      // An intake's owner reads its records through its Collection, never as files.
      if (
        accountIsFenced(storage, userId) ||
        storage.members.roleOf(workspaceId, userId)?.role !== "owner" ||
        storage.workspaces.intake(workspaceId)
      )
        throw notFound();
      const epochLogFloor = storage.getEpochLogFloor(workspaceId);
      const files = currentLayoutFiles(context, workspaceId, epochLogFloor, MAX_BROWSER_CANVASES);
      if (!files)
        throw relayError(
          "payload_too_large",
          `A browser opens a home with up to ${MAX_BROWSER_CANVASES} canvases, counting deleted ones. This home has at least ${MAX_BROWSER_CANVASES + 1}.`,
        );
      const bytes = files.reduce((sum, file) => sum + file.byteLength, 0);
      if (bytes > MAX_BROWSER_LAYOUT_BYTES)
        throw relayError(
          "payload_too_large",
          `A browser opens a home whose canvas layouts take up to ${MAX_BROWSER_LAYOUT_BYTES} bytes together, counting deleted ones. This home's take ${bytes}.`,
        );
      // Newest Room first, as the desktop's tabs are. A canvas with no Room of its own goes last.
      const home = files
        .flatMap((file) => {
          const face = readFace(file);
          if (face?.deleted) return [];
          const room = face?.roomId ? channelFolder(context, workspaceId, face.roomId) : null;
          return {
            file,
            title: face?.title ?? null,
            room,
            order: room?.folderPath === canvasFolder(file.id) ? room.createdAtMs : -1,
          };
        })
        .sort((a, b) => b.order - a.order);
      let canvas: BrowserCanvases["canvas"] = null;
      for (const each of home) {
        if (each.title === null || (canvasId && each.file.id !== canvasId)) continue;
        const layout = readLayout(each.file);
        canvas = layout && openCanvas(each.file, layout, each.room, epochLogFloor);
        if (canvas) break;
        // Its name reads and the rest doesn't, so it is no more readable than one that names nothing.
        each.title = null;
      }
      return {
        ok: true,
        userId,
        workspaceId,
        cursor: storage.shareLogHead(workspaceId),
        epochLogFloor,
        canvases: home.map(({ file, title }): BrowserCanvasSummary =>
          title === null
            ? { id: file.id, status: "unreadable" }
            : { id: file.id, title, status: "ready" },
        ),
        canvas,
      };
    }

    function readJson(file: LayoutFile): unknown {
      const blob =
        file.byteLength > LIVE_MARKDOWN_MAX_BYTES
          ? null
          : storage.getBlob(workspaceId, file.blobSha256);
      try {
        return blob && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob));
      } catch {
        return null;
      }
    }
    /** What a canvas's tab needs. Checking every widget of every canvas would cost far more than naming them. */
    function readFace(file: LayoutFile) {
      const face = LayoutFace.safeParse(readJson(file)).data;
      return face?.id === file.id ? face : null;
    }
    function readLayout(file: LayoutFile) {
      const layout = Layout.safeParse(readJson(file)).data;
      return layout?.id === file.id ? layout : null;
    }

    // A reference says only which work it names. Whether the owner's browser may see it, and where it is, are decided here.
    function openCanvas(
      file: LayoutFile,
      layout: Layout,
      room: ReturnType<typeof channelFolder>,
      epochLogFloor: number,
    ): BrowserCanvases["canvas"] {
      const objectId = storage.currentFileObjectId({
        workspaceId,
        versionId: "main",
        path: file.path,
      });
      if (!objectId) return null;
      const folder = canvasFolder(file.id);
      const reach = {
        kind: "workspace",
        role: "admin",
        reach: storage.memberReach(workspaceId, userId, "admin", "edit"),
      } as const;
      const shown = fileSideOf(reach)!;
      const fileOf = (target: { versionId: string; objectId: string }) => {
        if (target.versionId !== "main") return null;
        // The newest entry in a file's history may be a change the server refused, which leaves the file as it was.
        const current = storage.currentObjectFile({
          workspaceId,
          versionId: "main",
          objectId: target.objectId,
          epochLogFloor,
          inPlace: true,
        });
        if (current === null || current === "reset") return null;
        return visibleSharePath(shown, current.path) === current.path ? current : null;
      };
      let published: Map<string, string[]> | undefined;
      const destination = (target: WorkTarget | undefined): BrowserCanvasDestination => {
        switch (target?.kind) {
          case "file": {
            const current = fileOf(target);
            return current ? { kind: "file", objectId: target.objectId, ...current } : unavailable;
          }
          case "transactionalCollection": {
            const { datasetId, tableId } = target;
            const name = collections.canvasTable(userId, workspaceId, datasetId, tableId);
            return name === null ? unavailable : { kind: "collection", datasetId, tableId, name };
          }
          case "documentCollection": {
            const path = fileOf(target)?.path;
            const collection = path?.endsWith(COLLECTION_FILE)
              ? path.slice(0, -COLLECTION_FILE.length)
              : "";
            return collection &&
              !collection.split("/").some((part) => part.startsWith(".")) &&
              !hasDatasetAncestor(context, workspaceId, collection)
              ? { kind: "documentCollection", path: collection }
              : unavailable;
          }
          case "app": {
            const path = fileOf(target)?.path;
            const slash = path?.lastIndexOf("/") ?? -1;
            if (!path || slash < 1 || !APP_MARKERS.includes(path.slice(slash + 1)))
              return unavailable;
            const appRoot = path.slice(0, slash);
            published ??= ownerWorkspaceApps();
            const ids = published.get(appRoot) ?? [];
            return {
              kind: "app",
              name: appRoot.slice(appRoot.lastIndexOf("/") + 1),
              url: ids.length === 1 ? browserAppUrl(workspaceId, ids[0]!) : null,
            };
          }
          default:
            return unavailable;
        }
      };
      const references = [...new Set(workReferences(layout.cards))];
      const targets = workTargets(
        context,
        workspaceId,
        references.slice(0, MAX_BROWSER_CANVAS_WIDGETS),
      );
      return {
        layout,
        objectId,
        revision: file.blobSha256,
        hasDrawing: currentMainFile(context, workspaceId, inkPath(folder), epochLogFloor) !== null,
        room:
          room?.folderPath === folder &&
          room.type === "chat" &&
          workspaceGroupReachable(reach, layout.roomId, { channelKind: () => room.kind })
            ? { channelWireId: layout.roomId }
            : null,
        references: Object.fromEntries(
          references.map((reference) => {
            const to = BrowserCanvasDestination.safeParse(destination(targets.get(reference)));
            // One path too long for the contract must not take the canvas with it.
            return [reference, to.success ? to.data : unavailable];
          }),
        ),
      };
    }

    // Only what the owner published to the workspace, by its folder. A Member app names a folder its author chose,
    // so one never matches a widget. A home with more than these pages gives no app an address, because a second
    // publication of the same folder could be past them.
    function ownerWorkspaceApps() {
      const apps = new Map<string, string[]>();
      let cursor: string | null = "w";
      for (let page = 0; cursor?.startsWith("w"); page += 1) {
        if (page === MAX_APP_PAGES) return new Map<string, string[]>();
        const { rows, nextCursor } = workspaceAppPage(context, workspaceId, cursor);
        for (const { publicationId, publisherUserId } of rows) {
          if (publisherUserId !== userId) continue;
          const served = browserPublication(
            datasetHost,
            { kind: "named", workspaceId, userId },
            publicationId,
          );
          if (!served || served.member || served.candidate.versionId !== "main") continue;
          const { appRoot } = served.candidate;
          apps.set(appRoot, [...(apps.get(appRoot) ?? []), publicationId]);
        }
        cursor = nextCursor;
      }
      return apps;
    }
  };
}

function parseInput(body: unknown): { workspaceId: string; canvasId?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw notFound();
  const { workspaceId, canvasId, ...rest } = body as Record<string, unknown>;
  if (
    Object.keys(rest).length ||
    typeof workspaceId !== "string" ||
    (canvasId !== undefined && !Layout.shape.id.safeParse(canvasId).success)
  )
    throw notFound();
  try {
    return { workspaceId: parseWorkspaceId(workspaceId), canvasId: canvasId as string | undefined };
  } catch {
    throw notFound();
  }
}
