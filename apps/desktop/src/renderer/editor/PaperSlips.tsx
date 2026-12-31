import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Printer } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as Y from "yjs";
import { yDocToMarkdown } from "@dohc/ydoc-projection";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf } from "../path";
import { sha256 } from "../sha256";
import { GhostButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { PAPER_FORMAT, readOrder } from "./paper/order";
import { returnId } from "./paragraphFile";
import { matchesNote, type Slip } from "./slipDraft";
import type { PaperSource, SlipDesk } from "./useSlipHost";

type Props = {
  paper: PaperSource;
  source: NonNullable<SlipDesk["lending"]>;
  doc: Y.Doc;
  original: ProseMirrorNode;
  slips: Slip[];
  current(): boolean;
  back(): void;
  commit(slips: Slip[], at: number): void;
  preview(slips: Slip[], title: string): ReactNode;
};

const changed =
  "This order belongs to a different note or revision. Reopen Pull apart and make a fresh copy.";

// Catch even an edit and undo between saves while this live document exists.
// Reopening may seed a fresh Y.Doc from Markdown with different client clocks.
// Only the history entry and rich document travel across that boundary.
const printed = new WeakMap<Y.Doc, Map<string, string>>();

// Gather preserves the Yjs anchors of every piece we leave in place. Keep a
// longest increasing subsequence of original numbers, so moving the opening
// slip to the end doesn't rewrite every paragraph it passed. Compare ids,
// even when two slips read alike.
function arrange(slips: Slip[], order: number[]) {
  const tails: number[] = [];
  const previous: number[] = [];
  for (const number of order) {
    const longer = tails.findIndex((tail) => tail > number);
    const at = longer < 0 ? tails.length : longer;
    previous[number] = tails[at - 1] ?? 0;
    tails[at] = number;
  }
  const kept = new Set<number>();
  for (let n = tails.at(-1)!; n; n = previous[n]!) kept.add(n);
  return order.map((n) => ({ ...slips[n - 1]!, moved: !kept.has(n) }));
}

export function PaperSlips(props: Props) {
  const { paper, source, doc, original, slips, back, preview } = props;
  const { workspaceId, path, versionId, objectId } = source;
  const { channelId, folder } = paper;
  const session = useWorkspaceSession();
  const attempt = useRef<AbortController | null>(null);
  const access = useWorkspaceQuery(session, {
    key: JSON.stringify([channelId, path, objectId, versionId]),
    manual: true,
    load: async (signal) => {
      // Queries retain their last good value on failure. Only this attempt's
      // check can authorize it, even if a rejected read gave no reason.
      const checking = attempt.current?.signal;
      // Typed punctuation can lose its editor-only marks on the next launch.
      // Use the same rich Markdown for both the save check and the return id.
      const markdown = yDocToMarkdown(doc);
      const revision = await paper.check(signal, objectId, markdown);
      return { checking, revision, markdown };
    },
  });
  const [snapshot] = useState(() => Y.snapshot(doc));
  const [proposal, setProposal] = useState<Slip[]>();
  const reviewed = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => () => attempt.current?.abort(), [session]);

  async function run(action: "save" | "gather" | File) {
    if (attempt.current || !props.current()) return;
    attempt.current = new AbortController();
    const { signal } = attempt.current;
    setBusy(true);
    setError(undefined);
    if (action !== "gather") setProposal(undefined);
    try {
      await access.retry();
      if (signal.aborted) return;
      if (access.value?.checking !== signal || access.error)
        throw access.error || Error("Couldn’t confirm this canvas is private.");
      const { revision, markdown } = access.value;
      if (action === "gather" && revision !== reviewed.current) throw Error(changed);
      const identity = async (salt?: string) => {
        const id = await returnId(
          JSON.stringify([
            PAPER_FORMAT,
            workspaceId,
            versionId,
            objectId,
            path,
            revision,
            markdown,
          ]),
          salt,
        );
        const key = id.slice(0, 32);
        const prior = printed.get(doc);
        const stamp = await sha256(new Uint8Array(Y.encodeSnapshot(snapshot)));
        if (salt === undefined) {
          const records = prior ?? new Map<string, string>();
          records.set(key, stamp);
          printed.set(doc, records);
        } else if (prior?.has(key) && prior.get(key) !== stamp) throw Error(changed);
        return id;
      };
      let content: string | undefined;
      let next: Slip[] | undefined;
      if (action !== "gather") {
        const words = slips.map(({ node }) => node.textContent);
        if (action === "save") {
          setSaved(false);
          const [{ paperCopy }, id] = await Promise.all([import("./paper/print"), identity()]);
          if (signal.aborted) return;
          content = paperCopy(words, id);
        } else {
          const order = await readOrder(action, words, identity);
          if (signal.aborted) return;
          next = arrange(slips, order);
          if (matchesNote(original, next)) throw Error("This order reads exactly like your note.");
        }
      }
      if (!props.current() || !Y.equalSnapshots(snapshot, Y.snapshot(doc))) throw Error(changed);
      if (content) {
        // Main checks the private Room, version and export policy again
        // after the native picker, exactly as for a playable HTML copy.
        const result = await bridge().exportDocumentFile({
          workspaceId,
          suggestedName: "Paper slips",
          kind: "html",
          playable: { channelId, folder, paths: [path] },
          content,
        });
        if (!signal.aborted && result.path) setSaved(true);
      } else if (next) {
        reviewed.current = revision;
        setProposal(next);
      } else if (action === "gather" && proposal)
        props.commit(
          proposal,
          proposal.findIndex(({ id }, i) => id !== i),
        );
    } catch (cause) {
      if (!signal.aborted) {
        setProposal(undefined);
        setError(ipcErrorMessage(cause, "Couldn’t use these slips. Try again."));
      }
    } finally {
      if (!signal.aborted) {
        attempt.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <Overlay
      onClose={back}
      panelProps={{ ...dialogPanel("Paper slips"), className: "dohc-slips dohc-elevated" }}
    >
      <header>
        <Printer size={17} aria-hidden />
        <h2>Paper slips</h2>
        <span className="truncate text-muted">{basenameOf(path)}</span>
        <span className="ml-auto shrink-0 text-muted">{slips.length} slips</span>
      </header>
      <div className="slip-work">
        {proposal ? (
          preview(slips, "Original note")
        ) : (
          <section className="slip-letter">
            <h3>Take your note to the table</h3>
            <p>
              Save a private HTML copy. Anyone with it can read all {slips.length} slips. Only the
              words print. Formatting and link destinations stay in the note.
            </p>
            <PrimaryButton className="mt-3" disabled={busy} onClick={() => run("save")}>
              Save HTML
            </PrimaryButton>
            <h3>Cut and rearrange</h3>
            <p>
              Open the file in a browser, even offline. Print and cut the slips. Line up the squares
              in one column and choose a photo, or type the codes. Without a printer, tap the slip
              numbers.
            </p>
            <h3>Bring back the order</h3>
            <p>
              Choose <strong>Save order</strong> in the browser, then open the .order.txt file here.
              You can close this window and return through Pull apart if the note stays unchanged.
            </p>
            {saved && !error && (
              <p role="status" className="mt-4">
                Copy saved. Open it in a browser.
              </p>
            )}
          </section>
        )}
        {preview(proposal ?? slips, proposal ? "Paper order" : "Words to print")}
      </div>
      <footer>
        <GhostButton size="toolbar" onClick={back}>
          Back
        </GhostButton>
        {busy ? (
          <span role="status">Checking the note…</span>
        ) : error ? (
          <span role="alert" className="text-warning">
            {error}
          </span>
        ) : proposal ? (
          <span role="status">
            All slips matched. Gather once to apply. Undo restores the note.
          </span>
        ) : null}
        <input
          hidden
          type="file"
          accept=".txt"
          aria-label="Paper order file"
          ref={picker}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void run(file);
          }}
        />
        <SecondaryButton
          className="ml-auto"
          disabled={busy}
          onClick={() => picker.current?.click()}
        >
          Open order
        </SecondaryButton>
        {proposal && (
          <PrimaryButton disabled={busy} onClick={() => run("gather")}>
            Gather
          </PrimaryButton>
        )}
      </footer>
    </Overlay>
  );
}
