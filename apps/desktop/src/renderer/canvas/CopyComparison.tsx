import { Check, Copy } from "lucide-react";
import { useLayoutEffect, useReducer, useRef, useState, type RefObject } from "react";
import { isMain } from "../../canvasLayout";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { ACK_MS } from "../reducedMotion";
import { SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { comparisonPng, type ComparisonView } from "./imageComparePng";
import type { Size } from "./imageCompareGeometry";
import { withPicture } from "./storyPicture";
import type { CanvasContext, Placement, Source } from "./types";

type Picture = { file: Extract<Source, { kind: "file" }>; size?: Size };
type Feedback = "busy" | "copied" | { error: string };
const changed = "A picture changed. Reopen Compare to check the new pair.";
const privateOnly = "Copy image needs a private canvas on Main.";

// Mounted for one private Room and one pair of image loads, in either order.
export function CopyComparison({
  ctx,
  selected,
  stage,
  pictures,
  view,
  solo,
}: {
  ctx: CanvasContext;
  selected: readonly Placement[];
  stage: RefObject<HTMLDivElement | null>;
  pictures: Picture[];
  view: ComparisonView;
  solo: boolean;
}) {
  const session = useWorkspaceSession();
  const { workspaceId } = ctx;
  const [feedback, show] = useState<Feedback>();
  const attempt = useRef<AbortController | null>(null);
  const [take, releasePng] = useReducer((n: number) => n + 1, 0);
  const paths = selected.flatMap((p) => (p.source?.kind === "file" ? [p.source.path] : []));
  const shown = useWorkspaceQuery(session, {
    key: ctx.channel.id,
    load: async () => {
      const { tokens } = await bridge().fileTokens({ workspaceId, paths });
      return tokens;
    },
  });
  const image = useWorkspaceQuery(session, {
    key: String(take),
    manual: true,
    load: async (signal) => {
      const tokens = shown.value;
      if (
        !stage.current ||
        tokens?.length !== 2 ||
        tokens.some((t) => !t || !/^[a-f0-9]{32}$/.test(t))
      )
        throw new Error("Couldn’t verify both pictures. Reopen Compare and try again.");
      // Sharing and file contents can change without a layout edit, even
      // during a long decode. Do not release those pixels to the clipboard.
      const checkPair = async () => {
        const [{ channels }, current] = await Promise.all([
          bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
          bridge().fileTokens({ workspaceId, paths }),
        ]);
        signal.throwIfAborted();
        const room = channels.find((entry) => entry.id === ctx.channel.id);
        if (room?.fileLinks?.kind !== "any" || room.roomShared) throw new Error(privateOnly);
        if (tokens.some((token, i) => token !== current.tokens[i])) throw new Error(changed);
      };
      await checkPair();
      // A warm widget can keep an old path after a failed lookup.
      const references = selected.flatMap((p) => (p.reference ? [p.reference] : []));
      if (references.length) {
        const { links } = await bridge().describeWorkReferences({ workspaceId, references });
        signal.throwIfAborted();
        for (const [i, picture] of selected.entries()) {
          const link = links.find((entry) => entry.reference === picture.reference);
          if (link?.open?.to !== "file" || link.open.path !== paths[i] || !isMain(link.versionId))
            throw new Error(changed);
        }
      }
      const png = await comparisonPng(view, getComputedStyle(stage.current), (index, paint) => {
        const { file, size } = pictures[index];
        return withPicture(workspaceId, file, signal, (source) => {
          if (!size || source.naturalWidth !== size.width || source.naturalHeight !== size.height)
            throw new Error(changed);
          paint(source);
        });
      });
      signal.throwIfAborted();
      const [, { activeVersionId }] = await Promise.all([
        checkPair(),
        bridge().listWorkspaceVersions({ workspaceId }),
      ]);
      if (activeVersionId !== "main") throw new Error(privateOnly);
      return png;
    },
  });
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);
  const { width, x, y } = view.frames[0];
  useLayoutEffect(() => {
    if (feedback && feedback !== "busy") show(undefined);
  }, [solo, view.mode, view.cut, pictures[0].file.path, width, x, y]);
  useLayoutEffect(() => {
    if (feedback !== "copied") return;
    const timer = setTimeout(() => show(undefined), 2 * ACK_MS);
    return () => clearTimeout(timer);
  }, [feedback]);

  const unavailable = solo || pictures.some((p) => !p.size) || shown.pending;
  async function copy() {
    if (unavailable || attempt.current) return;
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    show("busy");
    try {
      await image.retry();
      if (signal.aborted) return;
      if (image.error || !image.value) {
        show({ error: ipcErrorMessage(image.error, "Couldn’t prepare the image. Try again.") });
        return;
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": image.value })]);
      if (!signal.aborted) show("copied");
    } catch {
      if (!signal.aborted) show({ error: "Couldn’t copy to the clipboard. Try again." });
    } finally {
      if (!signal.aborted) releasePng();
      attempt.current = null;
    }
  }

  const busy = feedback === "busy";
  const copied = feedback === "copied";
  const Icon = copied ? Check : Copy;
  return (
    <>
      <SecondaryButton
        className="ic-copy"
        aria-label="Copy image"
        aria-busy={busy}
        aria-disabled={unavailable || busy}
        title={
          solo
            ? "Show both pictures to copy the comparison"
            : "Copy this view as a PNG without controls. Animations use the first frame."
        }
        onClick={copy}
      >
        <Icon aria-hidden size={14} />
        {busy ? "Copying…" : copied ? "Copied" : "Copy image"}
      </SecondaryButton>
      <span role="status" className="ic-copied">
        {copied && "PNG copied · Paste on a canvas or elsewhere"}
      </span>
      {typeof feedback === "object" && (
        <span role="alert" className="ic-copy-error">
          {feedback.error}
        </span>
      )}
    </>
  );
}
