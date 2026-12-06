import { createContext, useEffect, useState, type ReactNode } from "react";
import { SandboxedVisualFrame } from "../SandboxedVisualFrame";
import { SecondaryButton } from "../ui/controls";

export const MAX_SVG_BYTES = 512 * 1024;
export type MarkdownVisualScope = { workspaceId: string; documentKey: string };
export const MarkdownVisualContext = createContext<MarkdownVisualScope | null>(null);

export function svgDataUrl(
  source: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, reason: "This SVG is empty." };
  const bytes = new TextEncoder().encode(trimmed).byteLength;
  if (bytes > MAX_SVG_BYTES) {
    return {
      ok: false,
      reason: `This SVG is ${Math.ceil(bytes / 1024)} KiB. dohc previews up to ${MAX_SVG_BYTES / 1024} KiB.`,
    };
  }
  const openTag = /<svg\b[^>]*>/i.exec(trimmed);
  if (!openTag) return { ok: false, reason: "This SVG could not be parsed." };
  const normalized = /\bxmlns\s*=/i.test(openTag[0])
    ? trimmed
    : `${trimmed.slice(0, openTag.index)}<svg xmlns="http://www.w3.org/2000/svg"${trimmed.slice(openTag.index + 4)}`;
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(normalized, "image/svg+xml");
    if (doc.querySelector("parsererror") || doc.documentElement?.localName?.toLowerCase() !== "svg")
      return { ok: false, reason: "This SVG could not be parsed." };
  }
  return { ok: true, url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}` };
}

export function VisualBlock(props: {
  language: "html-preview" | "svg";
  source: string;
  workspaceId?: string | null;
  documentKey?: string;
  onEditSource?: () => void;
  actions?: ReactNode;
  fallback?: ReactNode;
  debounceMs?: number;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const [html, setHtml] = useState(props.source);
  useEffect(() => {
    if (html === props.source) return;
    if (!props.debounceMs) return setHtml(props.source);
    const timer = setTimeout(() => setHtml(props.source), props.debounceMs);
    return () => clearTimeout(timer);
  }, [html, props.source, props.debounceMs]);
  const edit = props.onEditSource ? (
    <SecondaryButton size="row" onClick={props.onEditSource}>
      Edit source
    </SecondaryButton>
  ) : null;

  if (props.language === "html-preview") {
    if (!props.workspaceId) return <>{props.fallback ?? null}</>;
    return (
      <div className="dohc-visual-block" data-testid="markdown-html-preview">
        <SandboxedVisualFrame
          key={props.documentKey}
          html={html}
          workspaceId={props.workspaceId}
          title="HTML preview"
          mode="inline"
          autoRun={false}
          headerLabel="HTML preview"
          actions={
            <>
              {edit}
              {props.actions}
            </>
          }
        />
      </div>
    );
  }

  const encoded = svgDataUrl(props.source);
  const failed = !encoded.ok || broken === props.source;
  if (failed && props.fallback) return <>{props.fallback}</>;
  return (
    <div className="dohc-visual-block" data-testid="markdown-svg-preview">
      <div className="flex items-center gap-2 border-b border-line bg-panel-2 px-4 py-1 text-[12px] text-muted">
        <span className="min-w-0 flex-1">SVG diagram</span>
        {edit}
        {props.actions}
      </div>
      {failed ? (
        <div className="p-3 text-xs text-muted">
          <p className="m-0 mb-2">
            {encoded.ok ? "This SVG could not be displayed." : encoded.reason}
          </p>
          <pre className="m-0 overflow-auto rounded bg-panel-2 p-2">
            <code>{props.source}</code>
          </pre>
        </div>
      ) : (
        <div className="dohc-visual-svg-canvas" onClick={props.onEditSource}>
          <img
            src={encoded.url}
            alt="SVG diagram"
            className="block max-w-full h-auto"
            onError={() => setBroken(props.source)}
          />
        </div>
      )}
    </div>
  );
}
