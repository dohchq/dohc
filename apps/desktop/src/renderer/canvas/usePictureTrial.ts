import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { isMain } from "../../canvasLayout";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { referenceFor } from "./canvasStore";
import type { Picture, PictureFile } from "./pictureWall";
import type { CanvasContext } from "./types";

export type KeepPicture = (target: Picture, chosen: PictureFile, reference: string) => boolean;

const changed = "A picture changed. Refresh the preview before keeping it.";

export function usePictureTrial(
  ctx: CanvasContext,
  target: Picture,
  path: string | undefined,
  pictures: ReadonlySet<string>,
  keep: KeepPicture,
  close: () => void,
) {
  const { workspaceId, channel } = ctx;
  const session = useWorkspaceSession();
  const [read, setRead] = useState(() => crypto.randomUUID());
  const refresh = () => setRead(crypto.randomUUID());
  const original = target.source.path;
  const paths = useMemo(() => (path ? [original, path] : []), [original, path]);
  const key = JSON.stringify([read, paths, target.id, target.reference, target.bounds, channel.id]);
  const attempt = useRef<AbortController | null>(null);
  const [error, fail] = useState<string>();
  useLayoutEffect(() => {
    fail(undefined);
    return () => {
      attempt.current?.abort();
      attempt.current = null;
    };
  }, [key, session]);
  useLayoutEffect(
    () =>
      bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId && event.workspaceId !== workspaceId) return;
        // A picture can be edited while a different place is selected. Don't
        // reuse an old thumbnail with the token of its new contents.
        if (!event.paths || event.paths.some((file) => pictures.has(file))) {
          attempt.current?.abort();
          refresh();
        }
      }),
    [workspaceId, pictures],
  );

  // Only fingerprint the two files being tried, never an entire folder of photos.
  const shown = useWorkspaceQuery(session, {
    key,
    manual: !path,
    load: async () => {
      const { tokens } = await bridge().fileTokens({ workspaceId, paths });
      if (tokens.length !== 2 || tokens.some((t) => !t || !/^[a-f0-9]{32}$/.test(t)))
        throw new Error("Couldn’t read both pictures.");
      return tokens;
    },
  });
  const tokens = shown.value;
  // Moving to another frame rechecks the pair but reuses the decoded image.
  // Only a new image request can establish a new baseline for that path.
  const displayed = useRef(new Map<string, string>());
  useLayoutEffect(() => displayed.current.clear(), [read]);
  useLayoutEffect(() => {
    if (!tokens) return;
    for (const [i, file] of paths.entries()) {
      const token = tokens[i]!;
      const previous = displayed.current.get(file);
      if (previous && previous !== token) fail(changed);
      else displayed.current.set(file, token);
    }
  }, [paths, tokens]);
  const verified = useWorkspaceQuery(session, {
    key,
    manual: true,
    load: async (signal) => {
      if (!path || !tokens) throw new Error(changed);
      const reference = await referenceFor(workspaceId, { kind: "file", path });
      signal.throwIfAborted();
      const references = [target.reference, reference];
      const [{ links }, current, version, { channels }] = await Promise.all([
        bridge().describeWorkReferences({ workspaceId, references }),
        bridge().fileTokens({ workspaceId, paths }),
        bridge().listWorkspaceVersions({ workspaceId }),
        bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
      ]);
      const room = channels.find((entry) => entry.id === channel.id);
      if (version.activeVersionId !== "main" || room?.fileLinks?.kind !== "any" || room.roomShared)
        throw new Error("Try another picture needs a private canvas on Main.");
      for (const [index, ref] of references.entries()) {
        const link = links.find((item) => item.reference === ref);
        if (
          link?.open?.to !== "file" ||
          link.open.path !== paths[index] ||
          !isMain(link.versionId) ||
          current.tokens[index] !== tokens[index]
        )
          throw new Error(changed);
      }
      return reference;
    },
  });

  async function commit() {
    if (!path || !tokens || attempt.current) return;
    const controller = new AbortController();
    attempt.current = controller;
    await verified.retry();
    if (controller.signal.aborted) return;
    attempt.current = null;
    if (verified.error || !verified.value) {
      fail(ipcErrorMessage(verified.error, "Couldn’t check the pictures. Try again."));
    } else if (keep(target, { kind: "file", path }, verified.value)) {
      close();
    } else {
      fail("The canvas changed. Choose a place again.");
    }
  }

  return {
    read,
    refresh,
    commit,
    busy: verified.pending,
    ready: !!tokens,
    error: error ?? (shown.error ? "Couldn’t check both pictures." : undefined),
  };
}
