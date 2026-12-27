import { useEffect, useRef, useState } from "react";

export function useCopy(text: string, keepFailure = false) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    let next: "copied" | "failed" = "copied";
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      next = "failed";
    }
    clearTimeout(timer.current);
    setState(next);
    if (!keepFailure || next === "copied") timer.current = setTimeout(() => setState("idle"), 2000);
  };
  return { state, copy };
}

/**
 * Copies the person's own text. The button says Copied for 2 s. When the
 * browser refuses, a line says so in place and stays, and the text stays.
 * A status region says either result to a screen reader.
 */
export function CopyWork({
  text,
  label,
  failure,
}: {
  text: string;
  label: string;
  failure: string;
}) {
  const { state, copy } = useCopy(text, true);
  return (
    <>
      <button
        type="button"
        className="handoff-button secondary"
        aria-label={label}
        onClick={() => void copy()}
      >
        {state === "copied" ? "Copied" : "Copy"}
      </button>
      {state === "failed" && <p className="copy-failed">{failure}</p>}
      <span className="copy-status sr-only" role="status">
        {state === "copied" ? "Copied" : state === "failed" ? failure : ""}
      </span>
    </>
  );
}
