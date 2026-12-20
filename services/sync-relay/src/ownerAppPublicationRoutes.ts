import { parseApprovalAgent } from "@dohc/security-contract/approval-provenance";
import { appGrantRefusal } from "@dohc/security-contract/app-grants";
import { readBoundedJson } from "@dohc/service-http";
import {
  parseAppPublicationCandidate,
  parseAppCollectionCapability,
  type AppPublicationLimits,
} from "@dohc/security-contract/app-publication";
import { badRequest, notFound, relayError } from "./errors";
import { isIntakeCandidate } from "./intakeScope";
import { ticketRecord } from "./liveTicketInputs";
import { parseShareId, parseString } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";
import { readCurrentShareGrant } from "./storage/currentShareGrant";
import { includedCanvasApps } from "./storage/canvasApps";
import type { RelayDatasetHost } from "./datasetHost";
import { response as datasetResponse } from "./datasetRoutes";
import { getWorkspaceMembership } from "./storage/workspaceMembers";
import {
  reportUnsentApps,
  UNSENT_APPS_PER_REPORT,
  type UnsentAppReport,
} from "./storage/ownerAppSendFailures";
import type { StorageContext } from "./storage/context";
import { MAX_PAYLOAD_JSON_BYTES } from "./wireLimits";
import { validateUserWritePath } from "@dohc/workspace-core";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";

export type OwnerAppPublicationRoute = { route: "owner-app-publication"; workspaceId: string } & (
  | { action: "publish" | "unsent" }
  | {
      action: "read" | "readiness" | "withdraw" | "reactivate" | "collection-approval";
      publicationId: string;
    }
);

function response(value: unknown) {
  return new Response(JSON.stringify(value), {
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store",
    },
  });
}
function record(value: unknown, fields: string[], optional: string[] = []) {
  try {
    return ticketRecord(value, [
      ...fields,
      ...optional.filter(
        (field) => value !== null && typeof value === "object" && Object.hasOwn(value, field),
      ),
    ]);
  } catch {
    throw badRequest("Invalid publication fields.");
  }
}

function movedFromPublicationId(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))
    throw badRequest("Invalid previous publication.");
  return value;
}

function parseAppRoot(appRoot: unknown): string {
  if (typeof appRoot !== "string") throw badRequest("Invalid app root.");
  const path = validateUserWritePath(appRoot);
  if (!path.ok || path.normalized !== appRoot || classifyEngineFilePath(appRoot).kind !== "tracked")
    throw badRequest("Invalid app root.");
  return appRoot;
}

export function createOwnerAppPublicationRoutes(options: {
  storage: SyncRelayStorage;
  limits?: AppPublicationLimits;
  collectionsEnabled?: boolean;
  publishCanvasApp?: RelayDatasetHost["publishCanvasApp"];
  endShareWebLaunches?(launchHashes: readonly string[]): void;
  readiness?(input: {
    workspaceId: string;
    ownerUserId: string;
    publicationId: string;
    memberId?: string;
  }): unknown;
  isOwnerPublicationServable?(
    workspaceId: string,
    ownerUserId: string,
    publicationId: string,
  ): boolean;
  nowMs(): number;
}) {
  const limits = options.limits && { ...options.limits };
  if (
    limits &&
    [limits.maxFiles, limits.maxMetadataBytes, limits.maxBundleBytes].some(
      (value) => !Number.isSafeInteger(value) || value < 1,
    )
  ) {
    throw new Error("Invalid app publication limits.");
  }
  // The relay can't see the dohc window, so a grant only the window approves needs the owner's desktop session.
  const desktopOnly = async (fromDesktop: () => Promise<boolean>, reason: string) => {
    if (!(await fromDesktop())) throw relayError("conflict", reason);
  };
  return async (
    request: Request,
    route: OwnerAppPublicationRoute,
    ownerUserId: string,
    fromDesktop: () => Promise<boolean>,
  ) => {
    const { storage } = options;
    if (!limits || !storage.workspaces.isOwnedBy(route.workspaceId, ownerUserId)) throw notFound();
    if (route.action === "publish" && request.method === "GET") {
      const query = new URL(request.url).searchParams;
      if (query.size === 1 && query.has("canvasGrantId")) {
        const grantId = parseShareId(query.get("canvasGrantId")!);
        const current = readCurrentShareGrant(storage, { grantId });
        if (
          !current ||
          current.share.workspaceId !== route.workspaceId ||
          !options.publishCanvasApp
        )
          throw notFound();
        return response({
          generation: current.grant.generation,
          apps: includedCanvasApps(storage as StorageContext, route.workspaceId, grantId),
        });
      }
      if (
        [...query.keys()].some((key) => !["appRoot", "cursor", "audience"].includes(key)) ||
        query.getAll("appRoot").length > 1 ||
        query.getAll("cursor").length > 1 ||
        query.getAll("audience").length > 1 ||
        (query.has("audience") && query.get("audience") !== "owner")
      )
        throw badRequest("Invalid publication list query.");
      const cursor = query.get("cursor") ?? undefined,
        appRoot = query.get("appRoot") ?? undefined;
      if (cursor !== undefined && !/^[0-9a-f]{64}$/.test(cursor))
        throw badRequest("Invalid publication cursor.");
      if (appRoot !== undefined) parseAppRoot(appRoot);
      const listed = storage.listAppPublications({
        workspaceId: route.workspaceId,
        ownerUserId,
        limits,
        cursor,
        appRoot,
        ...(query.has("audience") ? { audience: "owner" as const } : {}),
      });
      if (!query.has("audience") || !options.isOwnerPublicationServable) return response(listed);
      const isServable = options.isOwnerPublicationServable;
      return response({
        ...listed,
        publications: listed.publications.map((row) =>
          !row.manifestUnavailable &&
          row.active &&
          row.audience === "owner" &&
          Array.isArray(row.datasetCapabilities) &&
          row.datasetCapabilities.length > 0 &&
          !isServable(route.workspaceId, ownerUserId, row.publicationId)
            ? { ...row, needsRefresh: true }
            : row,
        ),
      });
    }
    const reads = route.action === "read" || route.action === "readiness";
    if (request.method !== (reads ? "GET" : "POST")) throw relayError("method_not_allowed");
    if (route.action === "readiness") {
      const query = new URL(request.url).searchParams;
      const memberId = query.get("memberId") ?? undefined;
      if (
        [...query.keys()].some((key) => key !== "memberId") ||
        query.getAll("memberId").length > 1 ||
        (memberId !== undefined && (memberId.length < 1 || memberId.length > 128))
      )
        throw badRequest("Invalid readiness query.");
      if (!options.readiness) throw notFound();
      return response(
        options.readiness({
          workspaceId: route.workspaceId,
          ownerUserId,
          publicationId: route.publicationId,
          ...(memberId === undefined ? {} : { memberId }),
        }),
      );
    }
    const lookup =
      "publicationId" in route
        ? {
            workspaceId: route.workspaceId,
            publicationId: route.publicationId,
            ownerUserId,
            limits,
          }
        : null;
    if (route.action === "read") return response(storage.readAppPublication(lookup!));
    if (
      (route.action === "collection-approval" || route.action === "unsent") &&
      new URL(request.url).search
    )
      throw badRequest("This request does not accept a query.");
    if (
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json"
    )
      throw badRequest("Publication requests require application/json.");
    const signal = AbortSignal.any([request.signal, storage.unavailable]);
    let raw: unknown;
    try {
      raw = await readBoundedJson(request, MAX_PAYLOAD_JSON_BYTES, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof RangeError) throw relayError("payload_too_large");
      throw badRequest("Invalid publication JSON body.");
    }
    signal.throwIfAborted();
    if (!storage.workspaces.isOwnedBy(route.workspaceId, ownerUserId)) throw notFound();
    if (route.action === "unsent") {
      const input = record(raw, ["installId", "apps"]);
      if (!Array.isArray(input.apps)) throw badRequest("Invalid unsent apps.");
      if (input.apps.length > UNSENT_APPS_PER_REPORT)
        throw badRequest(
          `A report lists at most ${UNSENT_APPS_PER_REPORT} unsent apps; this one lists ${input.apps.length}.`,
        );
      const apps = input.apps.map((app: unknown): UnsentAppReport["apps"][number] => {
        const { appRoot, newest } = record(app, ["appRoot", "newest"]);
        if (typeof appRoot !== "string" || appRoot.length > 4096)
          throw badRequest("Invalid app root.");
        if (newest === null) return { appRoot: parseAppRoot(appRoot), newest };
        const { publicationId, ownerState } = record(newest, ["publicationId", "ownerState"]);
        if (typeof publicationId !== "string" || !/^[0-9a-f]{64}$/.test(publicationId))
          throw badRequest("Invalid newest publication.");
        if (ownerState !== "pending" && ownerState !== "current")
          throw badRequest("Invalid newest publication.");
        return { appRoot: parseAppRoot(appRoot), newest: { publicationId, ownerState } };
      });
      if (new Set(apps.map((app) => app.appRoot)).size !== apps.length)
        throw badRequest("Each unsent app is listed once.");
      const skipped = reportUnsentApps(storage as StorageContext, {
        workspaceId: route.workspaceId,
        ownerUserId,
        installId: parseString(input.installId, "installId", 256),
        apps,
        nowMs: options.nowMs(),
      });
      return response({ skipped });
    }
    if (
      route.action === "withdraw" ||
      route.action === "reactivate" ||
      route.action === "collection-approval"
    ) {
      const input = record(
        raw,
        route.action === "collection-approval"
          ? ["expectedAuthorityRevision", "capability"]
          : ["expectedAuthorityRevision"],
        route.action === "reactivate"
          ? [
              "agent",
              "movedFromPublicationId",
              "expectedCurrentPublicationId",
              "requireActiveBindingsFrom",
            ]
          : route.action === "withdraw"
            ? ["expectedCreatedAtMs"]
            : [],
      );
      if (
        !Number.isSafeInteger(input.expectedAuthorityRevision) ||
        Number(input.expectedAuthorityRevision) < 1
      )
        throw badRequest("Invalid publication authority revision.");
      if (route.action === "collection-approval") {
        if (!options.collectionsEnabled && input.capability !== null) throw notFound();
        let capability;
        try {
          capability =
            input.capability === null ? null : parseAppCollectionCapability(input.capability);
        } catch {
          throw badRequest("Invalid collection capability.");
        }
        return response(
          storage.approveAppCollection({
            ...lookup!,
            expectedAuthorityRevision: Number(input.expectedAuthorityRevision),
            capability,
          }),
        );
      }
      let agent;
      try {
        agent = parseApprovalAgent(input.agent);
      } catch {
        throw badRequest("Invalid publication agent.");
      }
      if (route.action === "reactivate") {
        const { candidate } = storage.readAppPublication(lookup!);
        const pin = storage.workspaces.intake(route.workspaceId);
        if (
          pin &&
          (agent ||
            input.movedFromPublicationId !== undefined ||
            !isIntakeCandidate(pin, candidate))
        )
          throw relayError(
            "conflict",
            "This deployment publishes only its registered intake app on its link.",
          );
        const refused = appGrantRefusal("share", candidate, false);
        if (refused?.rule === "window") await desktopOnly(fromDesktop, refused.reason);
        else if (refused) throw badRequest(refused.reason);
      }
      if (route.action === "withdraw") {
        const created = input.expectedCreatedAtMs;
        if (created !== undefined && (!Number.isSafeInteger(created) || Number(created) < 0))
          throw badRequest("Invalid publication creation time.");
        const { publication, launchHashes } = storage.withdrawAppPublication({
          ...lookup!,
          expectedAuthorityRevision: Number(input.expectedAuthorityRevision),
          ...(created === undefined ? {} : { expectedCreatedAtMs: Number(created) }),
        });
        if (launchHashes.length) options.endShareWebLaunches?.(launchHashes);
        return response(publication);
      }
      const expectedCurrent = input.expectedCurrentPublicationId;
      if (
        expectedCurrent !== undefined &&
        expectedCurrent !== null &&
        (typeof expectedCurrent !== "string" || !/^[0-9a-f]{64}$/.test(expectedCurrent))
      )
        throw badRequest("Invalid current publication.");
      const requireActiveBindingsFromRaw = input.requireActiveBindingsFrom;
      if (
        requireActiveBindingsFromRaw !== undefined &&
        (typeof requireActiveBindingsFromRaw !== "string" ||
          !/^[0-9a-f]{64}$/.test(requireActiveBindingsFromRaw))
      )
        throw badRequest("Invalid prior publication.");
      return response(
        storage.reactivateAppPublication({
          ...lookup!,
          expectedAuthorityRevision: Number(input.expectedAuthorityRevision),
          agent,
          movedFromPublicationId: movedFromPublicationId(input.movedFromPublicationId),
          ...(expectedCurrent === undefined
            ? {}
            : { expectedCurrentPublicationId: expectedCurrent as string | null }),
          ...(requireActiveBindingsFromRaw === undefined
            ? {}
            : { requireActiveBindingsFrom: requireActiveBindingsFromRaw }),
          nowMs: options.nowMs(),
        }),
      );
    }
    const audience =
      !!raw && typeof raw === "object" ? (raw as Record<string, unknown>).audience : undefined;
    const workspace = audience === "workspace",
      own = audience === "owner";
    const canvas = audience === "canvas";
    const fields = ["candidate", "expectedCurrentPublicationId"];
    const input =
      own || workspace
        ? record(raw, ["audience", ...fields], ["agent", "requireActiveBindingsFrom"])
        : record(
            raw,
            [
              ...(canvas ? ["audience", "reference"] : []),
              "shareId",
              "grantId",
              "expectedGrantGeneration",
              ...fields,
            ],
            canvas ? ["agent"] : ["agent", "movedFromPublicationId", "requireActiveBindingsFrom"],
          );
    // The version the publisher reviewed against, so an update never silently replaces another one.
    const expected = input.expectedCurrentPublicationId;
    if (expected !== null && (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)))
      throw badRequest("Invalid current publication.");
    const expectedCurrentPublicationId = typeof expected === "string" ? expected : null;
    const requireActiveBindingsFromRaw = input.requireActiveBindingsFrom;
    if (
      requireActiveBindingsFromRaw !== undefined &&
      (typeof requireActiveBindingsFromRaw !== "string" ||
        !/^[0-9a-f]{64}$/.test(requireActiveBindingsFromRaw))
    )
      throw badRequest("Invalid prior publication.");
    const requireActiveBindingsFrom =
      typeof requireActiveBindingsFromRaw === "string" ? requireActiveBindingsFromRaw : undefined;
    let owner;
    if (own) {
      owner = { workspaceId: route.workspaceId, ownerUserId };
    } else if (workspace) {
      const membership = getWorkspaceMembership(storage as StorageContext, route.workspaceId);
      if (!membership)
        throw relayError(
          "conflict",
          "This workspace has no members yet. Invite someone before you share an app with the workspace.",
        );
      owner = { workspaceId: route.workspaceId, shareId: membership.shareId, ownerUserId };
    } else {
      if (typeof input.shareId !== "string" || typeof input.grantId !== "string")
        throw badRequest("Invalid publication share or grant.");
      const shareId = parseShareId(input.shareId),
        grantId = parseShareId(input.grantId);
      const current = readCurrentShareGrant(storage, { grantId });
      if (
        !current ||
        current.share.shareId !== shareId ||
        current.share.workspaceId !== route.workspaceId ||
        current.share.granterUserId !== ownerUserId
      )
        throw notFound();
      const { grant } = current;
      if (
        !Number.isSafeInteger(input.expectedGrantGeneration) ||
        Number(input.expectedGrantGeneration) < 1
      )
        throw badRequest("Invalid publication grant generation.");
      if (input.expectedGrantGeneration !== grant.generation)
        throw relayError("conflict", "Publication grant changed.");
      owner = {
        workspaceId: route.workspaceId,
        ownerUserId,
        shareId,
        grantId,
        generation: grant.generation,
      };
    }
    let candidate;
    try {
      candidate = parseAppPublicationCandidate(input.candidate, limits);
    } catch {
      throw badRequest("Invalid publication candidate.");
    }
    const creates = candidate.capabilities.some(
      (capability) => capability.kind === "collection-create",
    );
    if (creates && candidate.external)
      throw badRequest("Apps that create Collection files can't call outside services.");
    const refused = appGrantRefusal(own ? "ownerPhone" : "share", candidate, false);
    if (refused && refused.rule !== "window") throw badRequest(refused.reason);
    if (own && creates)
      throw badRequest("Apps that create Collection files open on your phone only through a link.");
    if (refused) await desktopOnly(fromDesktop, refused.reason);
    if (workspace && creates)
      throw badRequest("Apps that create Collection files share only on a link.");
    let agent;
    try {
      agent = parseApprovalAgent(input.agent);
    } catch {
      throw badRequest("Invalid publication agent.");
    }
    const pin = storage.workspaces.intake(route.workspaceId);
    if (
      pin &&
      (own ||
        workspace ||
        agent ||
        input.movedFromPublicationId !== undefined ||
        !isIntakeCandidate(pin, candidate))
    )
      throw relayError(
        "conflict",
        "This deployment publishes only its registered intake app on its link.",
      );
    if (canvas) {
      const { publishCanvasApp } = options;
      const { reference } = input;
      if (
        !publishCanvasApp ||
        !("grantId" in owner) ||
        typeof reference !== "string" ||
        !/^[a-zA-Z0-9_-]{43}$/.test(reference)
      )
        throw notFound();
      await desktopOnly(fromDesktop, "Include an app from your desktop.");
      return datasetResponse(() =>
        publishCanvasApp({
          ...owner,
          reference,
          candidate,
          expectedCurrentPublicationId,
          agent,
        }),
      );
    }
    return response(
      storage.publishAppPublication({
        ...owner,
        expectedCurrentPublicationId,
        ...(requireActiveBindingsFrom === undefined ? {} : { requireActiveBindingsFrom }),
        agent,
        movedFromPublicationId: movedFromPublicationId(input.movedFromPublicationId),
        candidate,
        limits,
        blobs: [],
        nowMs: options.nowMs(),
      }),
    );
  };
}
