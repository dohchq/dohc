import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { Check, Maximize2, MessageCircle } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { bridge } from "../../bridge";
import { assetUrl } from "../../editor/imageSrc";
import { sha256 } from "../../sha256";
import { useWorkspaceQuery } from "../../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../../workspace/workspaceSession";
import { useRevisionChange } from "../../workspace/useRevisionChange";
import { basenameOf } from "../../path";
import { animate, popMark } from "../../reducedMotion";
import { GhostButton, PrimaryButton, SecondaryButton } from "../../ui/controls";
import { isComposingKey, isSendKey } from "../../ui/keys";
import { ChatImagePreview } from "../../workbench/ChatImagePreview";
import type { WaitingQuestion } from "./needsYouStack";
import "./comparison.css";

type Pair = { tokens: (string | null)[]; version: string | null; readId: string };

type Props = {
  workspaceId: string;
  frames: readonly { option: string; path: string; objectId: string; attachmentId: string }[];
  questionId: string;
  revision: number;
  reviewed?: string;
  resolved: boolean;
  replyId?: string;
  details?: readonly (string | null)[];
  question?: ReactNode;
  focus?: WaitingQuestion;
  selected?: string;
  select: (option: string, version: string) => void;
  note: string;
  setNote: (text: string) => void;
  open?: () => void;
  cancel?: () => void;
  sending: boolean;
  send?: (option: string, checkImages: (replyId: string) => Promise<boolean>) => void;
  children?: ReactNode;
};

// A local comparison can recognize the pair it showed, even across a lost send receipt.
// Keep no paths, labels or image bytes. Other devices and older answers stay unverified.
function reviewedPair(workspaceId: string, questionId: string, replyId: string, version?: string) {
  const key = "dohc:comparison:" + workspaceId;
  const id = JSON.stringify([questionId, replyId]);
  try {
    const pairs = new Map<string, string>(JSON.parse(localStorage.getItem(key) ?? "[]"));
    if (version) {
      pairs.set(id, version);
      localStorage.setItem(key, JSON.stringify([...pairs].slice(-256)));
    }
    return pairs.get(id);
  } catch {
    return undefined;
  }
}

export function Comparison(props: Props) {
  const { workspaceId, frames, reviewed, resolved, replyId, questionId } = props;
  const paths = frames.map((frame) => frame.path);
  const session = useWorkspaceSession();
  const pair = useWorkspaceQuery(session, {
    key: JSON.stringify(frames),
    load: async () => {
      const { tokens: raw } = await bridge().fileTokens({ workspaceId, paths });
      if (raw.length !== 2) return null;
      // Each verified file can be inspected. Only a complete pair can be chosen or sent.
      const tokens = raw.map((value) => (value && /^[a-f0-9]{32}$/.test(value) ? value : null));
      const readId = crypto.randomUUID();
      if (tokens.includes(null)) return { tokens, version: null, readId };
      // Follow a rename but never substitute a different attachment or swap the option labels.
      const version = await sha256(
        JSON.stringify(
          frames.map(({ option, objectId, attachmentId }, i) => [
            option,
            objectId,
            attachmentId,
            tokens[i],
          ]),
        ),
      );
      return { tokens, version, readId };
    },
  });
  useRevisionChange(props.revision, pair.retry);
  // The canvas revision covers chat and unscoped activity. A save or an engine
  // capture that names just the changed files can arrive without either.
  const [left, right] = paths;
  const { retry } = pair;
  useLayoutEffect(
    () =>
      bridge().onWorkspaceActivity((event) => {
        if (event.workspaceId && event.workspaceId !== workspaceId) return;
        if (event.paths?.some((path) => path === left || path === right)) void retry();
      }),
    [workspaceId, left, right, retry],
  );
  const shown = pair.error !== null ? null : pair.value;
  const check = useRef<AbortController | null>(null);
  const [unverified, setUnverified] = useState<string>();
  useLayoutEffect(() => setUnverified(undefined), [shown?.version]);
  const answerable = !!props.send;
  useLayoutEffect(
    () => () => check.current?.abort(),
    [session, shown?.version, props.selected, props.note, reviewed, answerable],
  );
  // The review panel focuses its first control as soon as it shows the
  // question. Keep the choices mounted while the previews load.
  if (shown === undefined && props.open) return null;
  const answered = resolved || !!replyId;
  const previous = answered ? replyId && reviewedPair(workspaceId, questionId, replyId) : reviewed;
  const changed = !!previous && previous !== shown?.version;
  const review =
    !answered && props.selected !== undefined && (!shown?.version || previous !== shown.version);

  // Recheck both files while holding the shared Room send lock. Nothing has been posted yet.
  async function confirm(id: string) {
    if (!shown?.version) return false;
    const request = new AbortController();
    check.current = request;
    const result = await bridge()
      .fileTokens({
        workspaceId,
        paths,
        imageObjectIds: [frames[0]!.objectId, frames[1]!.objectId],
      })
      .catch(() => null);
    if (request.signal.aborted) return false;
    if (
      !result ||
      result.tokens.length !== 2 ||
      result.tokens.some((token, i) => token !== shown.tokens[i])
    ) {
      // A disk save may have beaten capture. Describe only the pair now on
      // screen, instead of keeping a send error beside a newer pair.
      await retry();
      if (!request.signal.aborted) setUnverified(shown.version);
      return false;
    }
    setUnverified(undefined);
    reviewedPair(workspaceId, questionId, id, shown.version);
    return true;
  }

  return (
    <Pictures
      {...props}
      pair={shown}
      review={review}
      selected={answered && (changed || !previous) ? undefined : props.selected}
      retry={retry}
      confirm={confirm}
      notice={
        shown === undefined ? null : !shown?.version ? (
          <p role="alert">
            Couldn’t verify both images.{" "}
            <SecondaryButton onClick={() => void retry()}>Try again</SecondaryButton>
          </p>
        ) : answered && changed ? (
          <p role="alert">
            The images have changed since this answer. These are the current files.
          </p>
        ) : answered && !previous ? (
          <p role="status">
            These are the current files. The versions reviewed with this answer are unknown.
          </p>
        ) : review ? (
          <p role="alert">
            {changed ? "An image changed." : "Check both images."} Choose again to send your answer.
          </p>
        ) : !answered && unverified === shown.version ? (
          <p role="alert">Couldn’t verify both images. Check the files and try again.</p>
        ) : null
      }
    />
  );
}

function Pictures(
  props: Props & {
    pair: Pair | null | undefined;
    notice: ReactNode;
    review: boolean;
    retry: () => Promise<void>;
    confirm: (replyId: string) => Promise<boolean>;
  },
) {
  const { frames, selected, sending, send, focus, pair } = props;
  const id = useId();
  const root = useRef<HTMLElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const chosenByKey = useRef(false);
  const [preview, inspect] = useState<number | null>(null);
  // Retain a successful image until the bytes change. Replace a pending or
  // failed request after capture so its late error can't hide the new preview.
  const [loaded, setLoaded] = useState<Record<number, { pair: Pair; ok: boolean }>>({});
  useLayoutEffect(() => {
    inspect(null);
    setLoaded({});
  }, [pair?.tokens[0], pair?.tokens[1]]);
  const choiceIndex = frames.findIndex(({ option }) => option === selected);
  const choice = frames[choiceIndex];
  const choiceId = choice && `${id}-option-${choiceIndex}`;
  const images = frames.map(({ path, objectId }, index) => {
    const status = loaded[index];
    const ready = status?.ok && status.pair.tokens[index] === pair?.tokens[index];
    const attempt = ready ? status.pair : pair;
    return {
      path,
      name: basenameOf(path),
      ready,
      failed: status?.pair === pair && !status?.ok,
      // Give a retry its own URL so the browser can't reuse a pending request.
      src: attempt?.tokens[index]
        ? assetUrl(props.workspaceId, path, objectId) +
          "&contentToken=" +
          attempt.tokens[index] +
          "&read=" +
          attempt.readId
        : "",
    };
  });
  const enabled = !!send && !sending && !!pair?.version && images.every((image) => image.ready);
  const canSend = enabled && !!choice && !props.review;
  const current = preview !== null ? images[preview] : undefined;
  useLayoutEffect(() => {
    if (!focus || !root.current) return;
    const button =
      root.current.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      root.current.querySelector<HTMLElement>("[aria-pressed]");
    (button ?? root.current).focus({ preventScroll: true });
  }, [focus]);
  // Wait for Send answer to be enabled so Enter won't activate the previously focused image.
  useLayoutEffect(() => {
    if (!chosenByKey.current) return;
    chosenByKey.current = false;
    sendRef.current?.focus();
  });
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
  function cancel() {
    if (!props.cancel || sending) return;
    root.current?.querySelectorAll<HTMLButtonElement>(".cv-compare-choice")[choiceIndex]?.focus();
    props.cancel();
  }
  function pick(index: number, byKey = false) {
    if (!enabled || !pair?.version) return;
    const frame = frames[index]!;
    if (selected !== frame.option || props.review) {
      chosenByKey.current = byKey;
      const mark = root.current?.querySelectorAll(".cv-compare-mark")[index];
      if (mark) popMark(mark);
      props.select(frame.option, pair.version);
    } else if (byKey) {
      // The same number won't cause a render.
      sendRef.current?.focus();
    } else {
      cancel();
    }
  }
  return (
    <section
      className="cv-compare"
      data-testid={props.open ? "comparison" : "needs-you-comparison"}
      data-chat-escape-local={choice && props.cancel ? "true" : undefined}
      tabIndex={-1}
      ref={root}
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKey(event) || preview !== null) return;
        const writing = event.target instanceof HTMLTextAreaElement;
        if (props.cancel && choice && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (writing) {
            (canSend ? sendRef : cancelRef).current?.focus();
          } else cancel();
          return;
        }
        if (choice && send && (writing || event.metaKey || event.ctrlKey) && isSendKey(event)) {
          event.preventDefault();
          if (canSend && !event.repeat) send(choice.option, props.confirm);
          return;
        }
        if (
          !enabled ||
          event.repeat ||
          writing ||
          event.target instanceof HTMLInputElement ||
          event.metaKey ||
          event.altKey ||
          event.ctrlKey
        )
          return;
        if (event.key === "1" || event.key === "2") {
          event.preventDefault();
          pick(Number(event.key) - 1, true);
        }
      }}
    >
      {props.open && (
        <header>
          <div>{props.question}</div>
          <GhostButton onClick={props.open}>
            <MessageCircle size={14} aria-hidden />
            Open in Room
          </GhostButton>
        </header>
      )}
      {!props.open && props.notice}
      <div className="cv-compare-pair">
        {frames.map(({ option, path }, index) => {
          const image = images[index]!;
          const { failed } = image;
          const active = option === selected && !props.review;
          const detail = props.details?.[index];
          const detailId = `${id}-detail-${index}`;
          const fileId = `${id}-file-${index}`;
          return (
            <div className="cv-compare-frame" key={option}>
              <button
                type="button"
                className="cv-compare-choice"
                aria-keyshortcuts={enabled ? String(index + 1) : undefined}
                aria-label={"Choose " + option}
                aria-describedby={detail ? `${detailId} ${fileId}` : fileId}
                aria-pressed={active}
                aria-disabled={!enabled}
                onClick={() => pick(index)}
              >
                <span className="cv-compare-image">
                  {pair === undefined ? (
                    "Loading…"
                  ) : !pair || !image.src || failed ? (
                    "Preview unavailable"
                  ) : (
                    <img
                      key={image.src}
                      src={image.src}
                      alt={image.name}
                      draggable={false}
                      onLoad={() =>
                        setLoaded((before) => ({ ...before, [index]: { pair, ok: true } }))
                      }
                      onError={() =>
                        setLoaded((before) => ({ ...before, [index]: { pair, ok: false } }))
                      }
                    />
                  )}
                </span>
                <span className="cv-compare-label">
                  <span className="cv-compare-mark" aria-hidden>
                    {active ? <Check size={14} strokeWidth={3} /> : index + 1}
                  </span>
                  <span>
                    <strong id={`${id}-option-${index}`}>{option}</strong>
                    {detail && <span id={detailId}>{detail}</span>}
                    <small id={fileId} title={path}>
                      {image.name}
                    </small>
                  </span>
                </span>
              </button>
              {!image.src ? null : failed ? (
                <SecondaryButton
                  className="absolute top-2 right-2"
                  onClick={() => {
                    void props.retry();
                    setLoaded((before) => {
                      const next = { ...before };
                      delete next[index];
                      return next;
                    });
                  }}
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
      {send && (choice || props.open) && (
        <div className="cv-compare-answer">
          {choice ? (
            <textarea
              aria-label={chatWords.answerNote}
              aria-describedby={choiceId}
              placeholder="Add an optional note…"
              rows={1}
              readOnly={sending}
              value={props.note}
              onChange={(event) => props.setNote(event.target.value)}
            />
          ) : (
            <span>Select an image to choose it.</span>
          )}
          {props.cancel && (
            <GhostButton ref={cancelRef} disabled={sending} onClick={cancel}>
              {chatWords.cancel}
            </GhostButton>
          )}
          <PrimaryButton
            ref={sendRef}
            aria-describedby={choiceId}
            disabled={!canSend}
            onClick={() => choice && send(choice.option, props.confirm)}
          >
            {sending ? "Sending…" : chatWords.sendAnswer}
          </PrimaryButton>
        </div>
      )}
      {props.open && props.notice}
      {props.children}
      {current?.src && preview !== null && (
        <ChatImagePreview
          current={current}
          close={() => inspect(null)}
          sequence={{
            index: pair?.version ? preview : 0,
            count: pair?.version ? images.length : 1,
            move: (step) => inspect((preview + step + images.length) % images.length),
          }}
        />
      )}
    </section>
  );
}
