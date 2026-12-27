import { useEffect, useRef, useState, type ReactNode } from "react";
import { bridge } from "./bridge";
import { useSeenWidget } from "./canvas/seen";
import { documentVersionKey } from "./documentVersionKey";
import { assetUrl } from "./editor/imageSrc";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";

// A workspace refresh needn't replace a playing audio or video element.
// Show the player immediately. Compare this file on each refresh, sharing the
// answer with its widget. The caller keys this component by workspace and path.
export function MediaFile({
  workspaceId,
  path,
  revision,
  children,
}: {
  workspaceId: string;
  path: string;
  revision: number;
  children: (url: string) => ReactNode;
}) {
  const seen = useSeenWidget();
  const { value: token, retry } = useWorkspaceQuery(useWorkspaceSession(), {
    key: documentVersionKey(workspaceId, path, revision),
    load: async () => {
      try {
        const { tokens } = await bridge().fileTokens({ workspaceId, paths: [path] });
        return tokens[0] ?? null;
      } catch {
        return null;
      }
    },
  });
  const [version, setVersion] = useState(revision);
  const previous = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (token === undefined) return;
    // When comparison fails, preserve the usual refresh and try once more for the widget.
    if (token === null || token !== previous.current) setVersion(revision);
    const first = previous.current === undefined && !seen?.typed();
    previous.current = token;
    if (token !== null) seen?.file(token, first);
    else if (seen) {
      const timer = setTimeout(() => void retry(), 2000);
      return () => clearTimeout(timer);
    }
  }, [token, revision, retry, seen]);
  return children(assetUrl(workspaceId, path) + "?v=" + version);
}
