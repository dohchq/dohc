import { memo, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { bridge } from "../bridge";
import { assetUrl } from "../editor/imageSrc";
import { useReducedMotion } from "../useReducedMotion";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import type { Report } from "./types";

const REPORT_ID = "canvas-background";

function onVisibility(changed: () => void) {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}
const windowVisible = () => document.visibilityState !== "hidden";

// A deleted file fails to load just before the canvas hears it is gone, so a
// failure is told only once it has lasted.
function useLastingFailure(failure: unknown, tell: () => void) {
  const latest = useRef(tell);
  latest.current = tell;
  const since = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (failure === undefined) return void (since.current = undefined);
    since.current ??= Date.now();
    const timer = setTimeout(() => latest.current(), since.current + 1500 - Date.now());
    return () => clearTimeout(timer);
  }, [failure]);
}

export const backgroundPictureUrl = (workspaceId: string, path: string, revision: string) =>
  assetUrl(workspaceId, path) + "?v=" + revision;

type PictureProps = { url: string; onError?: () => void };

// SVG, WebP and PNG can all move, so less motion shows only their first frame.
export function CanvasPicture({ url, onError }: PictureProps) {
  return useReducedMotion() ? (
    <FirstFrame url={url} onError={onError} />
  ) : (
    <img src={url} alt="" draggable={false} onError={onError} />
  );
}

function FirstFrame({ url, onError }: PictureProps) {
  const frame = useRef<HTMLCanvasElement>(null);
  const failed = useRef(onError);
  failed.current = onError;
  useEffect(() => {
    let live = true;
    const image = new Image();
    image.onload = () => {
      const canvas = frame.current;
      if (!live || !canvas) return;
      // An SVG can have no size of its own, and draws sharp at any.
      const width = image.naturalWidth || 1920;
      const height = image.naturalHeight || 1080;
      const most = /\.svg\?/.test(url) ? Infinity : 1;
      const scale = Math.min(most, 3840 / Math.max(width, height));
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    };
    image.onerror = () => {
      if (live) failed.current?.();
    };
    image.src = url;
    return () => {
      live = false;
    };
  }, [url]);
  return <canvas ref={frame} />;
}

type Props = {
  workspaceId: string;
  // The picture's versioned URL.
  picture?: string;
  // The page's path, and a value that moves when the file may have changed.
  page?: string;
  pageRevision: string;
  // Whether the page may run, and whether its canvas is in view.
  play: boolean;
  onScreen: boolean;
  // Set where a person starts the page. A page that changed since they did
  // doesn't run, and this asks for them to start it again.
  onReplaced?: () => void;
  report: Report;
};

// A canvas's own background, painted over its style and under its widgets. It
// takes no pointer or keyboard, and its page runs only while someone can see it.
export const CanvasBackground = memo(function CanvasBackground(props: Props) {
  const { workspaceId, picture, page, pageRevision, play, onScreen, onReplaced } = props;
  const reduced = useReducedMotion();
  const visible = useSyncExternalStore(onVisibility, windowVisible);
  const report = useRef(props.report);
  report.current = props.report;
  const [unshown, setUnshown] = useState<string>();
  useLastingFailure(unshown === picture ? unshown : undefined, () =>
    report.current(
      "dohc could not show this canvas’s background picture.",
      undefined,
      null,
      REPORT_ID,
    ),
  );
  const started = useRef<string | null>(null);
  const running = !!page && play && onScreen && visible && !reduced;
  // A start is for the page as it was then, so anything that comes between the
  // start and its first read ends it.
  const startedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!play) return void (started.current = startedAt.current = null);
    startedAt.current ??= pageRevision;
    if (started.current === null && !(running && startedAt.current === pageRevision))
      onReplaced?.();
  }, [play, running, pageRevision, onReplaced]);
  return (
    <div className="cv-backdrop" aria-hidden inert>
      {picture && <CanvasPicture url={picture} onError={() => setUnshown(picture)} />}
      {running && (
        <BackgroundPage
          key={page}
          workspaceId={workspaceId}
          path={page}
          revision={pageRevision}
          started={started}
          onReplaced={onReplaced}
          report={report}
        />
      )}
    </div>
  );
});

function BackgroundPage({
  workspaceId,
  path,
  revision,
  started,
  onReplaced,
  report,
}: {
  workspaceId: string;
  path: string;
  revision: string;
  started: RefObject<string | null>;
  onReplaced?: () => void;
  report: RefObject<Report>;
}) {
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: `canvas-background:${path}`,
    manual: true,
    // A failure is an answer too, so it takes the place of the page before it.
    load: async (): Promise<{ html?: string; failure?: unknown }> => {
      try {
        const file = await bridge().readWorkspaceText({ workspaceId, relativePath: path });
        if (file.truncated)
          throw new Error("This background is over 2 MB. dohc runs backgrounds up to 2 MB.");
        return { html: file.text };
      } catch (failure) {
        return { failure };
      }
    },
  });
  const reread = read.retry;
  useEffect(() => void reread(), [reread, revision]);
  const { html, failure } = read.value ?? {};
  const replaced = useRef(onReplaced);
  replaced.current = onReplaced;
  // The person started a page that couldn't be read, not whatever comes next.
  useEffect(() => {
    if (failure !== undefined) started.current ??= "";
  }, [failure, started]);
  useLastingFailure(failure, () => {
    report.current(
      "dohc could not read this canvas’s background.",
      failure,
      onReplaced ? null : () => void reread(),
      REPORT_ID,
    );
    onReplaced?.();
  });

  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (html === undefined) return;
    if (replaced.current && started.current !== null && started.current !== html)
      return replaced.current();
    started.current = html;
    let live = true;
    let token: string | undefined;
    const close = () => {
      if (token)
        void bridge()
          .visualPreview({ action: "close", workspaceId, token })
          .catch(() => undefined);
    };
    bridge()
      .visualPreview({ action: "open", workspaceId, kind: "file", html })
      .then(
        (opened) => {
          if (opened.kind !== "opened") return;
          token = opened.token;
          if (live) setUrl(opened.url);
          else close();
        },
        (cause: unknown) => {
          if (!live) return;
          report.current("dohc could not run this canvas’s background.", cause, null, REPORT_ID);
          replaced.current?.();
        },
      );
    return () => {
      live = false;
      setUrl(undefined);
      close();
    };
  }, [html, workspaceId, started, report]);
  // `inert` on a parent doesn't reach a frame in another process, so its scripts
  // could still take focus, close menus and receive typing without `allow`.
  return url ? (
    <iframe
      key={url}
      title="Canvas background"
      allow="focus-without-user-activation 'none'; autoplay 'none'"
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      tabIndex={-1}
    />
  ) : null;
}
