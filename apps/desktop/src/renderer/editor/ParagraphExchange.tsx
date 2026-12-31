import type { EditorState } from "@tiptap/pm/state";
import { Mail, MailOpen } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf } from "../path";
import { CopyButton } from "../ui/CopyButton";
import { GhostButton, PrimaryButton } from "../ui/controls";
import { buildUnifiedDiffLines, computeTextDiff, LineText } from "../workbench/unifiedDiff";
import { readReply, returnId } from "./paragraphFile";
import { lendingProblem, matchReply, paragraphKey } from "./paragraphReply";
import type { Slip } from "./slipDraft";
import type { SlipDesk } from "./useSlipHost";

type Props = {
  source: NonNullable<SlipDesk["lending"]>;
  state: EditorState;
  exchange: File | number;
  draft: Slip[];
  dirty: boolean;
  stale: boolean;
  current(): boolean;
  back(): void;
  close(): void;
  commit(slips: Slip[], at: number): void;
  preview(slips: Slip[], at: number): ReactNode;
};

const stopped = "The note changed or editing stopped. Reopen Pull apart to try again.";

export function ParagraphExchange(props: Props) {
  return typeof props.exchange === "number" ? (
    <Lend {...props} index={props.exchange} />
  ) : (
    <BringBack {...props} file={props.exchange} />
  );
}

function Lend({ state, index, source, back, stale, current, close }: Props & { index: number }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const attempt = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (stale) attempt.current?.abort();
    return () => attempt.current?.abort();
  }, [stale]);
  const problem = lendingProblem(state, index);
  const text = state.doc.child(index).textContent;

  async function save() {
    if (attempt.current || problem || stale || !current()) return;
    const key = paragraphKey(state, source, index);
    if (!key) return setError(stopped);
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setSaving(true);
    setError(undefined);
    try {
      const [{ paragraphCard }, id] = await Promise.all([import("./paragraphCard"), returnId(key)]);
      if (signal.aborted || !current() || paragraphKey(state, source, index) !== key) return;
      const { path } = await bridge().exportDocumentFile({
        workspaceId: source.workspaceId,
        suggestedName: "Paragraph",
        kind: "html",
        content: paragraphCard(text, id),
      });
      if (!signal.aborted && path) close();
    } catch (cause) {
      if (!signal.aborted) setError(ipcErrorMessage(cause, "Couldn’t save this paragraph."));
    } finally {
      if (!signal.aborted) {
        attempt.current = null;
        setSaving(false);
      }
    }
  }

  return (
    <Overlay
      onClose={saving && !stale ? undefined : back}
      panelProps={{
        ...dialogPanel("Lend a paragraph"),
        className: "dohc-slips dohc-elevated slip-lend",
      }}
    >
      <header>
        <Mail size={17} aria-hidden />
        <h2>Lend a paragraph</h2>
        <span className="ml-auto text-muted">Slip {index + 1}</span>
      </header>
      <section className="slip-letter">
        {problem ? (
          <p role="alert">{problem}</p>
        ) : (
          <>
            <p>Anyone with the file can read and edit this copy. Only these words go with it.</p>
            <article dir="auto">{text}</article>
            <p>
              Send the HTML file yourself. Your friend can open it offline in a browser, edit and
              choose <strong>Save reply</strong>. When they send the file back, open this note and
              choose <strong>Pull apart → Bring back</strong>.
            </p>
          </>
        )}
        {(stale || error) && <p role="alert">{stale ? stopped : error}</p>}
      </section>
      <footer>
        <GhostButton size="toolbar" disabled={saving && !stale} onClick={back}>
          Back
        </GhostButton>
        {!problem && !stale && (
          <PrimaryButton className="ml-auto" disabled={saving} onClick={save}>
            {saving ? "Saving…" : "Save HTML"}
          </PrimaryButton>
        )}
      </footer>
    </Overlay>
  );
}

async function review(file: File, { state, source, draft }: Props) {
  const data = await readReply(file);
  const match = await matchReply(state, source, draft, data);
  const lines = buildUnifiedDiffLines(computeTextDiff(data.original, data.reply));
  const before = lines.find((line) => line.kind === "removed");
  const after = lines.find((line) => line.kind === "added");
  return { data, match, before, after };
}

function BringBack(props: Props & { file: File }) {
  const { file, source, state, draft, dirty, stale, current, back, commit, preview } = props;
  const [result, setResult] = useState<Awaited<ReturnType<typeof review>>>();
  const [error, setError] = useState<string>();
  const [original, showOriginal] = useState(false);
  useLayoutEffect(() => {
    let cancelled = false;
    void review(file, props).then(
      (next) => {
        if (!cancelled) setResult(next);
      },
      (cause) => {
        if (!cancelled) setError(ipcErrorMessage(cause, "Couldn’t read this reply."));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [file, source, state, draft]);

  const problem = stale ? stopped : (error ?? result?.match.problem);
  const proposed = !problem && result?.match.slips ? result.match : null;

  function keep() {
    if (original) return;
    if (!proposed || !current() || paragraphKey(state, source, proposed.index) !== proposed.key)
      return setError(stopped);
    commit(proposed.slips, proposed.at);
  }

  return (
    <Overlay
      onClose={back}
      panelProps={{ ...dialogPanel("Bring back"), className: "dohc-slips dohc-elevated" }}
    >
      <header>
        <MailOpen size={17} aria-hidden />
        <h2>Bring back</h2>
        <span className="truncate text-muted">{basenameOf(source.path)}</span>
        {proposed && (
          <GhostButton className="ml-auto" onClick={() => showOriginal(!original)}>
            {original ? "Preview reply" : "Preview original"}
          </GhostButton>
        )}
      </header>
      <div className="slip-work">
        <section className="slip-letter">
          {problem && <p role="alert">{problem}</p>}
          {!result && !problem && <p role="status">Checking the original…</p>}
          {result && (
            <>
              <h3>{proposed ? "As sent" : "Original in reply file"}</h3>
              <article dir="auto">
                {result.before ? <LineText line={result.before} /> : result.data.original}
              </article>
              <h3>Their version</h3>
              <article dir="auto" data-reply="">
                {result.after ? <LineText line={result.after} /> : result.data.reply}
              </article>
            </>
          )}
        </section>
        {preview(proposed && !original ? proposed.slips : draft, proposed?.at ?? -1)}
      </div>
      <footer>
        <GhostButton size="toolbar" onClick={back}>
          Back
        </GhostButton>
        {proposed && (
          <span>
            {dirty
              ? `Gather your draft with this reply on slip ${proposed.at + 1}. Undo restores both.`
              : `Only slip ${proposed.at + 1} will change. You can undo this.`}
          </span>
        )}
        <div className="ml-auto flex gap-2">
          {result && (
            <CopyButton label="Copy reply" size="button" getText={() => result.data.reply} />
          )}
          {proposed && (
            <PrimaryButton disabled={original} onClick={keep}>
              {dirty ? "Gather with reply" : "Keep reply"}
            </PrimaryButton>
          )}
        </div>
      </footer>
    </Overlay>
  );
}
