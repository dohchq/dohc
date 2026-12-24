import { z } from "zod";
import { isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { readBoundedBytes, readBoundedJson } from "@dohc/service-http";
import {
  APP_PUBLICATION_MAX_BLOB_BYTES,
  APP_PUBLICATION_MAX_BUNDLE_BYTES,
} from "@dohc/security-contract/app-publication";
import { APP_OPERATION_HEADER } from "@dohc/security-contract/app-backend";
import { markDatasetServerNotFound } from "../ipc/errorWords";
import { readDatasetResponse } from "../ipc/readDatasetResponse";
import type { AppData } from "../ipc/bridgeContract";
import { readData, writeData } from "./appData";
import { createLocalAppLaunchHost, LocalAppUnavailableError } from "./localAppLaunch";
import { classifyServerError } from "./serverDatasetApps";
import type { ShareViewIdentity } from "./registryStore";
import { recordedShareSelector } from "./shareViewRecords";
import { shareViewIdentityIsIntact } from "./shareViewMarker";
import { joinedByAccount } from "./shareWriteGate";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const descriptor = z.strictObject({
  publicationId: digest,
  authorityRevision: z.number().int().positive(),
  accessRevision: digest,
  files: z
    .array(
      z.strictObject({
        path: z.enum(["bundle.js", "bundle.css", "page.json"]),
        byteLength: z.number().int().nonnegative().max(APP_PUBLICATION_MAX_BLOB_BYTES),
        contentType: z.string(),
        sha256: digest,
      }),
    )
    .min(1)
    .max(3),
});
const unavailable = () => Error("This shared app is unavailable.");

// Only main sees the signed-in session and the launch revision. The widget names a
// reference, never a workspace on the server, a source folder or a caller.
export async function receivedCanvasApp(input: {
  reference: string;
  signal: AbortSignal;
  credentials: { userId: string; relayUrl?: string };
  currentView(): ShareViewIdentity | undefined;
  send(path: string, init: RequestInit): Promise<Response>;
}) {
  const { signal, reference, credentials } = input;
  const shareId = input.currentView()?.shareId;
  const current = () => {
    signal.throwIfAborted();
    const view = input.currentView();
    const selector = recordedShareSelector(view?.grantedSelector);
    if (
      !view ||
      !shareViewIdentityIsIntact(view) ||
      view.shareId !== shareId ||
      !joinedByAccount(view, credentials) ||
      view.ended ||
      !selector ||
      selector.wholeWorkspace ||
      selector.versionId !== null
    )
      throw unavailable();
  };
  current();
  if (!shareId || shareId === "." || shareId === "..") throw unavailable();
  const base = `/sync/shares/${encodeURIComponent(shareId)}/apps/${reference}`;
  const inspect = async (signal: AbortSignal) => {
    current();
    const response = await input.send(base, { signal });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw unavailable();
    }
    const value = descriptor.parse(await readBoundedJson(response, 8192, signal));
    current();
    return value;
  };
  const selected = await inspect(signal);
  if (!selected) return null;
  const { publicationId, authorityRevision, accessRevision } = selected;
  const headers = { "x-dohc-canvas-revision": accessRevision };
  const check = async (_id: string, _revision: number, signal: AbortSignal) => {
    const active = await inspect(signal);
    if (
      active?.accessRevision !== accessRevision ||
      active.publicationId !== publicationId ||
      active.authorityRevision !== authorityRevision
    )
      throw unavailable();
  };
  const request = async (
    action: string,
    body: unknown,
    active = signal,
    // What the server says the approved operation does. An older server doesn't say.
    answered?: (operation: string | null) => void,
  ) => {
    current();
    let init: RequestInit;
    if (action === "upload") {
      const { bytes, ...meta } = body as { bytes: Uint8Array };
      init = {
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          "x-dohc-app-meta": encodeURIComponent(JSON.stringify(meta)),
        },
        body: new Uint8Array(bytes),
      };
    } else {
      if (action === "query") {
        action = "invoke";
        body = { ...(body as object), readOnly: true };
      }
      if (action !== "invoke" && action !== "file") throw unavailable();
      init = {
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      };
    }
    let response: Response | undefined;
    try {
      response = await input.send(`${base}/${action}`, {
        ...init,
        method: "POST",
        signal: active,
      });
      if (response.ok || response.status === 409) {
        const value = await readDatasetResponse(response, action, active);
        current();
        answered?.(response.headers.get(APP_OPERATION_HEADER));
        if (response.ok) return value;
      } else await response.body?.cancel();
    } catch (error) {
      current();
      active.throwIfAborted();
      if (isAppBackendRuntimeError(error)) throw error;
      // A write may have committed even if its response never arrived or was cut short.
      // The app kit retains the submission key for an uncertain result.
      if (!response || response.ok)
        throw new LocalAppUnavailableError("The sharing server did not answer.", { cause: error });
    }
    current();
    if (response.status === 413) throw new RangeError();
    throw classifyServerError(
      markDatasetServerNotFound(
        unavailable(),
        response.status,
        null,
        response.headers.get("retry-after"),
      ),
      active,
    );
  };
  // The server takes a request without a name only when the app has one Collection, so from then on
  // both forms are that one.
  let onlyOne = false;
  /** Runs what the app asked for, and tells its widget what it read or wrote. */
  const watched = async (
    action: string,
    body: unknown,
    active: AbortSignal | undefined,
    onData: (data: AppData) => void,
  ) => {
    if (action !== "invoke" && action !== "query") return request(action, body, active);
    const asked = body as { operation?: unknown; input?: unknown; dataset?: unknown };
    // The share names no Collection, only the app's own name for it.
    const named = typeof asked.dataset === "string" ? asked.dataset : "";
    let kind: string | null = null;
    const run = async () => {
      const answer = await request(action, body, active, (operation) => (kind = operation));
      onlyOne ||= !named;
      return answer;
    };
    const nameOf = () => (onlyOne ? "" : named);
    // Only the answer says whether this was a write, so it counts as one until then.
    const answer =
      action === "query"
        ? await run()
        : await writeData(onData, run, (value) =>
            kind === "write"
              ? { dataset: nameOf(), revision: (value as { revision?: unknown } | null)?.revision }
              : null,
          );
    // Without the server's word every answer is compared, so a change made elsewhere is never missed.
    const data = kind === "write" ? null : readData(nameOf(), asked, answer);
    if (data) onData(data);
    return answer;
  };
  return {
    publicationId,
    /** `onCrash` hears only that the app stopped. Its error can name the owner's private data. */
    async launch(onCrash: () => void, onData: (data: AppData) => void) {
      if (
        selected.files.reduce((total, file) => total + file.byteLength, 0) >
        APP_PUBLICATION_MAX_BUNDLE_BYTES
      )
        throw unavailable();
      // createAppDocument checks lengths, types and digests before serving any bytes.
      const files = await Promise.all(
        selected.files.map(async (file) => {
          current();
          const response = await input.send(
            `${base}/blobs/${file.sha256}?authorityRevision=${authorityRevision}`,
            { headers, signal },
          );
          if (!response.ok) {
            await response.body?.cancel();
            throw unavailable();
          }
          return { ...file, bytes: await readBoundedBytes(response, file.byteLength, signal) };
        }),
      );
      current();
      const lifetime = new AbortController();
      const host = await createLocalAppLaunchHost({
        lifetime: lifetime.signal,
        isolated: true,
        checkOnHandoff: true,
        backend: {
          localBudget: () => false,
          browserPublication: () => ({ files, authorityRevision }),
          assertBrowserPublication: current,
          checkBrowserPublication: check,
          request: (_id, action, body, active) => watched(action, body, active, onData),
          readBrowserFile: (_id, body, active) => request("file", body, active),
        },
      });
      try {
        const launch = await host.launchSession(publicationId, signal, {
          keepAlive: true,
          onCrash: () => onCrash(),
          onData,
        });
        launch.ended.addEventListener("abort", () => lifetime.abort(), { once: true });
        return launch;
      } catch (error) {
        lifetime.abort();
        throw error;
      }
    },
  };
}
