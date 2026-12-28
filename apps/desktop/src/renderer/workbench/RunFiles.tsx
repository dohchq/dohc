import { activityAffectsFiles } from "../../ipc/bridgeConstants";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import { useEffect, useMemo, useState } from "react";
import type { ChatMessageRecord, ChatRunRecord } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { Ref } from "../ui/Ref";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { soleAgentRunId } from "./EngineHistory";

// One recent page for the Room, only when it has ended runs. History may be
// catching up or incomplete. Missing rows say nothing about what a run did.
export function useRunFiles(
  workspaceId: string,
  channelId: string,
  messages: readonly ChatMessageRecord[],
  runs: Readonly<Record<string, ChatRunRecord>>,
  files: readonly { path: string }[] | undefined,
) {
  const replies = useMemo(() => {
    const last = new Map<string, string>();
    if (!files?.length) return last;
    for (const message of messages) {
      const run = runs[message.id];
      if (
        run?.endedAtMs !== undefined &&
        run.threadId === message.threadId &&
        message.authorKind === "agent" &&
        message.deletedAtMs === undefined
      ) {
        last.set(run.runId, message.id);
      }
    }
    return last;
  }, [files, messages, runs]);

  const { value, retry, error } = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, channelId, ...replies]),
    manual: replies.size === 0,
    load: async (signal) => {
      const read = () => bridge().listEngineMoments({ workspaceId, limit: 50 });
      let page = await read();
      for (const delay of [100, 250, 500, 1000]) {
        if (!("status" in page) || page.status !== "updating") break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        signal.throwIfAborted();
        page = await read();
      }
      if ("status" in page) return null;
      // History is newest first. Follow the original object through renames.
      // A deleted object or a later owner of its path retires the link.
      const latest = new Map<string, string | null>();
      const occupied = new Set<string>();
      const paths = new Map<string, Map<string, string>>();
      for (const moment of page.moments) {
        const { objectId, path } = moment;
        if (objectId && !latest.has(objectId)) {
          latest.set(
            objectId,
            moment.protected || moment.operation === "delete" || occupied.has(path) ? null : path,
          );
        }
        occupied.add(path);
        const current = objectId && latest.get(objectId);
        if (!objectId || !current || moment.protected || moment.operation === "delete") continue;
        const runId = soleAgentRunId(moment);
        const reply = runId && replies.get(runId);
        if (!reply) continue;
        const saved = paths.get(reply) ?? new Map<string, string>();
        saved.set(current, objectId);
        paths.set(reply, saved);
      }
      return paths;
    },
  });
  useEffect(() => {
    if (!replies.size) return;
    const refresh = createActivityCoalescer(() => void retry());
    const stop = bridge().onWorkspaceActivity((event) => {
      if ((!event.workspaceId || event.workspaceId === workspaceId) && activityAffectsFiles(event))
        refresh.schedule();
    });
    return () => {
      refresh.cancel();
      stop();
    };
  }, [workspaceId, replies.size, retry]);
  return useMemo(() => {
    if (error || !files || !value?.size) return;
    // A file may arrive in the listing after the reply, or leave it later.
    const available = new Set(files.map((file) => file.path));
    const byMessage = new Map<string, SavedFile[]>();
    for (const [reply, paths] of value) {
      const present = [...paths].flatMap(([path, objectId]) =>
        available.has(path) ? [{ path, objectId }] : [],
      );
      if (present.length) byMessage.set(reply, present);
    }
    return byMessage;
  }, [files, value, error]);
}

const PREVIEW = 3;

type SavedFile = { path: string; objectId: string };

export function RunFiles({
  paths,
  open,
  workspaceId,
}: {
  paths: SavedFile[];
  open: (path: string, anchor?: string, expectedObjectId?: string) => void;
  workspaceId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted [&>button]:min-h-7">
      <span className="mr-1">Saved changes</span>
      {(expanded ? paths : paths.slice(0, PREVIEW)).map(({ path, objectId }) => (
        <SavedLink
          key={objectId}
          workspaceId={workspaceId}
          path={path}
          objectId={objectId}
          open={open}
        />
      ))}
      {paths.length > PREVIEW && (
        <button
          type="button"
          aria-expanded={expanded}
          className="rounded px-1 hover:bg-hover hover:text-ink"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : `+${paths.length - PREVIEW} more`}
        </button>
      )}
    </div>
  );
}

function SavedLink({
  workspaceId,
  path,
  objectId,
  open,
}: SavedFile & {
  workspaceId: string;
  open: (path: string, anchor?: string, expectedObjectId?: string) => void;
}) {
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, objectId, path]),
    manual: true,
    load: async (signal) => {
      const page = await bridge().listEngineMoments({ workspaceId, objectId, limit: 1 });
      signal.throwIfAborted();
      const latest = "status" in page ? undefined : page.moments[0];
      if (
        !latest ||
        latest.protected ||
        latest.operation === "delete" ||
        latest.objectId !== objectId ||
        latest.path !== path
      )
        return false;
      open(path, undefined, objectId);
      return true;
    },
  });
  return (
    <>
      <Ref path={path} folder onOpen={() => void query.retry()} />
      {(query.error || query.value === false) && (
        <span role="status">Couldn’t confirm this file. Try again.</span>
      )}
    </>
  );
}
