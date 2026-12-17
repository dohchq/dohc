import { useEffect, useState } from "react";
import { Icon } from "./icons";
import type { CollectionTarget } from "./NamedCollections";
import { namedRequest } from "./namedRecipient";

export interface NamedAppEntry {
  publicationId: string;
  name: string;
  kind: "workspace" | "member";
  authorName: string | null;
  url: string;
}

function targetKey(target: CollectionTarget): string {
  return "grantId" in target ? `g:${target.grantId}` : `w:${target.workspaceId}`;
}

/** Reachable Workspace Publications and Member apps for the workspace sidebar. */
export function NamedAppsList(props: { target: CollectionTarget; disabled?: boolean }) {
  const [apps, setApps] = useState<NamedAppEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const key = targetKey(props.target);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void (async () => {
      const response = (await namedRequest("/api/named/apps", controller.signal, props.target)) as {
        ok?: unknown;
        apps?: unknown;
      } | null;
      if (controller.signal.aborted) return;
      if (response?.ok !== true || !Array.isArray(response.apps)) {
        throw new Error("Unavailable");
      }
      setApps(response.apps as NamedAppEntry[]);
    })().catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [key, attempt]);

  if (failed) {
    return (
      <p role="alert">
        dohc could not load Apps.{" "}
        <button type="button" className="named-link" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </p>
    );
  }
  if (!apps?.length) return null;
  return (
    <>
      <p className="section-label">Apps</p>
      {apps.map((app) => (
        <a
          key={app.publicationId}
          className="handoff-button secondary named-file"
          href={app.url}
          aria-disabled={props.disabled || undefined}
        >
          <Icon name="grid" size={15} />
          <span>
            {app.name}
            {app.kind === "member" && app.authorName ? ` · by ${app.authorName}` : ""}
          </span>
        </a>
      ))}
    </>
  );
}
