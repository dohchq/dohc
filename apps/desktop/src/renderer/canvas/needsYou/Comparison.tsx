import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { Check, Maximize2, MessageCircle } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { assetUrl } from "../../editor/imageSrc";
import { basenameOf } from "../../path";
import { animate, popMark } from "../../reducedMotion";
import { GhostButton, PrimaryButton, SecondaryButton } from "../../ui/controls";
import { isComposingKey, isSendKey } from "../../ui/keys";
import { ChatImagePreview } from "../../workbench/ChatImagePreview";
import type { WaitingQuestion } from "./needsYouStack";
import "./comparison.css";

export function Comparison(props: {
  workspaceId: string;
  frames: readonly { option: string; path: string; objectId?: string }[];
  details?: readonly (string | null)[];
  question: ReactNode;
  focus?: WaitingQuestion;
  selected?: string;
  select: (option: string) => void;
  note: string;
  setNote: (text: string) => void;
  open: () => void;
  sending: boolean;
  send?: (option: string) => void;
  children: ReactNode;
}) {
  const { frames, selected, sending, send, focus } = props;
  const root = useRef<HTMLElement>(null);
  const [preview, inspect] = useState<number | null>(null);
  const [loaded, setLoaded] = useState<Record<number, boolean>>({});
  const ready = frames.every((_, index) => loaded[index]);
  const enabled = !!send && !sending && ready;
  const choice = frames.find(({ option }) => option === selected);
  const images = frames.map(({ path, objectId }) => ({
    path,
    name: basenameOf(path),
    src: assetUrl(props.workspaceId, path, objectId),
  }));
  const current = preview !== null ? images[preview] : undefined;
  useLayoutEffect(() => {
    if (!focus || !root.current) return;
    const button =
      root.current.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      root.current.querySelector<HTMLElement>("[aria-pressed]");
    (button ?? root.current).focus({ preventScroll: true });
  }, [focus]);
  const sawOpen = useRef(false);
  useLayoutEffect(() => {
    if (send) sawOpen.current = true;
    const reply = root.current?.querySelector(".cv-compare-reply");
    if (!reply || !sawOpen.current) return;
    sawOpen.current = false;
    animate(
      reply,
      [
        { opacity: 0.4, transform: "translateY(6px)" },
        { opacity: 1, transform: "none" },
      ],
      "move",
    );
  }, [send, props.children]);
  function pick(index: number) {
    if (!enabled) return;
    const frame = frames[index]!;
    if (selected !== frame.option) {
      const mark = root.current?.querySelectorAll(".cv-compare-mark")[index];
      if (mark) popMark(mark);
      props.select(frame.option);
    }
  }
  return (
    <section
      className="cv-compare"
      data-testid="comparison"
      tabIndex={-1}
      ref={root}
      onKeyDown={(event) => {
        if (
          !enabled ||
          event.defaultPrevented ||
          isComposingKey(event) ||
          event.repeat ||
          preview !== null ||
          event.target instanceof HTMLTextAreaElement ||
          event.metaKey ||
          event.altKey ||
          event.ctrlKey
        )
          return;
        if (event.key === "1" || event.key === "2") {
          event.preventDefault();
          pick(Number(event.key) - 1);
        }
      }}
    >
      <header>
        <div>{props.question}</div>
        <GhostButton onClick={props.open}>
          <MessageCircle size={14} aria-hidden />
          Open in Room
        </GhostButton>
      </header>
      <div className="cv-compare-pair">
        {frames.map(({ option, path }, index) => {
          const image = images[index]!;
          const active = option === selected;
          return (
            <div className="cv-compare-frame" key={option}>
              <button
                type="button"
                className="cv-compare-choice"
                aria-label={"Choose " + option}
                aria-pressed={active}
                aria-disabled={!enabled}
                onClick={() => pick(index)}
              >
                <span className="cv-compare-image">
                  {loaded[index] === false ? (
                    "Preview unavailable"
                  ) : (
                    <img
                      src={image.src}
                      alt={image.name}
                      draggable={false}
                      onLoad={() => setLoaded((before) => ({ ...before, [index]: true }))}
                      onError={() => setLoaded((before) => ({ ...before, [index]: false }))}
                    />
                  )}
                </span>
                <span className="cv-compare-label">
                  <span className="cv-compare-mark" aria-hidden>
                    {active ? <Check size={14} strokeWidth={3} /> : index + 1}
                  </span>
                  <span>
                    <strong>{option}</strong>
                    {props.details?.[index] && <span>{props.details[index]}</span>}
                    <small title={path}>{image.name}</small>
                  </span>
                </span>
              </button>
              {loaded[index] === false ? (
                <SecondaryButton
                  className="absolute top-2 right-2"
                  onClick={() =>
                    setLoaded((before) => {
                      const next = { ...before };
                      delete next[index];
                      return next;
                    })
                  }
                >
                  {noticesWords.tryAgain}
                </SecondaryButton>
              ) : (
                <button
                  type="button"
                  className="cv-compare-inspect"
                  aria-label={"Inspect " + option}
                  title="View full size"
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    inspect(index);
                  }}
                >
                  <Maximize2 size={16} aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </div>
      {send && (
        <div className="cv-compare-answer">
          {choice ? (
            <textarea
              aria-label={chatWords.answerNote}
              placeholder="Add an optional note…"
              rows={1}
              disabled={sending}
              value={props.note}
              onChange={(event) => props.setNote(event.target.value)}
              onKeyDown={(event) => {
                if (enabled && !isComposingKey(event) && isSendKey(event) && !event.repeat) {
                  event.preventDefault();
                  send(choice.option);
                }
              }}
            />
          ) : (
            <span>Select an image to choose it.</span>
          )}
          <PrimaryButton
            disabled={!enabled || !choice}
            onClick={() => choice && send(choice.option)}
          >
            {sending ? "Sending…" : chatWords.sendAnswer}
          </PrimaryButton>
        </div>
      )}
      {props.children}
      {current && preview !== null && (
        <ChatImagePreview
          current={current}
          close={() => inspect(null)}
          sequence={{
            index: preview,
            count: images.length,
            move: (step) => inspect((preview + step + images.length) % images.length),
          }}
        />
      )}
    </section>
  );
}
