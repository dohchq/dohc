import { collectionWords } from "@dohc/interface-words/collections";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { canvasWords as words } from "@dohc/interface-words/workspace";
import { workReferences } from "@dohc/workspace-contracts/canvas";
import { WorkRecordId } from "@dohc/workspace-contracts/links";
import { PHONE_WORK_REFERENCE_BATCH } from "@dohc/workspace-contracts/phone-reads";
import { randomUUID } from "expo-crypto";
import { useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { useAccount } from "../account/AccountProvider";
import { additions, place, widgetKey } from "../canvas/arrangement";
import { useCanvasSession } from "../canvas/CanvasSession";
import { connectedCanvases, shownCards, type CanvasCard } from "../canvas/connected/model";
import {
  changeWidget,
  matches,
  targetOf,
  unchanged,
  type ReadyCanvas,
  type Target,
} from "../canvas/connected/widget";
import { choose, dismissChoices } from "../confirm";
import { useShowing, useVisible } from "../conversation/useVisible";
import { haptics } from "../haptics";
import { ActionPill } from "../notices/ActionPill";
import type { ServerClient } from "../server/client";
import { canWriteFiles } from "../server/fileWrites";
import { readWorkReferences } from "../server/workspaceReads";
import { useTheme } from "../theme";
import { TOUCH } from "../touch";
import { recordKey, type CollectionView, type WorkspaceCollections } from "./collectionStore";

type Placement = { target: Target; card: CanvasCard; canUndo: boolean };

function readable(collections: WorkspaceCollections, view: CollectionView) {
  const { datasetId, opened, description } = view;
  if (!opened || !description || view.problem || view.refused || view.queryUnsupported) return;
  const { tableId, record } = opened;
  const table = description.tables.find((t) => t.tableId === tableId);
  if (
    !table?.canRead ||
    table.canPlaceRecords !== true ||
    !description.history ||
    record.version === null ||
    !WorkRecordId.safeParse(record.id).success ||
    (table.primaryFieldId !== null && record.values[table.primaryFieldId] !== record.id)
  )
    return;
  const key = recordKey(datasetId, tableId, record.id);
  const last = collections.changes().get(key);
  if (collections.actions().has(key) || (last && last.state.kind !== "saved")) return;
  return {
    key,
    source: { kind: "table", datasetId, tableId, recordId: record.id } as const,
    table: table.name,
    stamp: JSON.stringify([
      key,
      record.version,
      description.history,
      description.revision,
      description.revisionSha256,
    ]),
  };
}

// A duplicate Add keeps the existing widget. Resolve it only when there's no insertion receipt.
// A match can explain where the record is, but never gives permission to undo someone else's Add.
async function existingCard(
  client: ServerClient,
  workspaceId: string,
  canvas: ReadyCanvas,
  key: string,
  current: () => boolean,
) {
  const cards = shownCards(canvas.layout);
  const refs = workReferences(cards);
  const { signal } = new AbortController();
  for (let i = 0; i < refs.length && current(); i += PHONE_WORK_REFERENCE_BATCH) {
    const batch = refs.slice(i, i + PHONE_WORK_REFERENCE_BATCH);
    const answer = await readWorkReferences(client, workspaceId, batch, signal, "canvas").catch(
      () => null,
    );
    if (!answer || !current()) return;
    const match = batch.find((ref) => widgetKey(answer.references[ref]) === key);
    if (match) return cards.find((c) => c.reference === match);
  }
}

/** Only the open owner's store can supply both the record and a confirmed, writable canvas. */
export function RecordPlacement({ view, title }: { view: CollectionView; title: string }) {
  const theme = useTheme();
  const { home } = useCanvasSession();
  const { data, signIn, collections, currentWorkspaceId, workspaces, choosingWorkspace } =
    useAccount();
  const owner =
    workspaces.status === "ready"
      ? workspaces.workspaces.find((w) => w.workspaceId === currentWorkspaceId)
      : null;
  const record = collections && readable(collections, view);
  const allowed = !!(
    record &&
    data?.isOpen() &&
    signIn?.isCurrent() &&
    !choosingWorkspace &&
    owner?.canOpen &&
    owner.showOnPhone &&
    canWriteFiles(data, owner) &&
    data.workspaceId === owner.workspaceId &&
    collections?.workspaceId === data.workspaceId &&
    home.workspaceId === data.workspaceId &&
    home.instance === data.instance
  );
  const visible = useVisible() && allowed;
  const showing = useShowing(visible);
  const [placed, setPlaced] = useState<Placement | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const picking = useRef(false);
  const busy = useRef(false);
  const canvas = home.canvases.find((c) => c.id === placed?.target.id);
  const confirmed = placed && matches(placed.target, canvas) && unchanged(canvas, placed.card);
  useLayoutEffect(() => {
    if (!allowed) setProblem(null);
    if (
      !allowed ||
      (placed && home.status === "ready" && canvas?.status !== "loading" && !confirmed)
    )
      setPlaced(null);
  }, [allowed, placed, home.status, canvas, confirmed]);
  useLayoutEffect(
    () => () => {
      if (picking.current) {
        picking.current = false;
        dismissChoices();
      }
    },
    [data, signIn, visible],
  );

  const choices = home.status === "ready" ? home.canvases.filter((c) => c.status === "ready") : [];
  if (
    !allowed ||
    !data ||
    !signIn ||
    !collections ||
    !record ||
    (!choices.length && !saving && !problem)
  )
    return null;

  const save = async (selected: ReadyCanvas, before?: CanvasCard) => {
    const active = showing();
    const current = () => active() && data.isOpen() && signIn.isCurrent();
    if (busy.current || picking.current || !current()) return;
    busy.current = true;
    setSaving(true);
    setProblem(null);
    try {
      const target = targetOf(selected);
      const model = connectedCanvases(data, signIn);
      const read = () => model.snapshot().canvases.find((c) => c.id === target.id);
      if (!before) {
        // An open row can outlive its list page. Verify the same record and history before placing it.
        const sameRecord = () => {
          const now = collections.view();
          return now && readable(collections, now)?.stamp === record.stamp;
        };
        const refreshed = sameRecord() && (await collections.reloadRecord());
        if (!current()) return;
        if (!refreshed || !sameRecord()) {
          setProblem(collectionWords.recordChanged);
          return;
        }
      }
      const into = read();
      if (!matches(target, into) || selected.layout.title !== into.layout.title) {
        setProblem(words.changed);
        return;
      }
      const id = before?.id ?? randomUUID();
      const choice = {
        source: record.source,
        display: { kind: "record", name: title, table: record.table } as const,
      };
      const edit = before
        ? { changes: [{ before, to: null }] }
        : { changes: [], additions: additions([place(shownCards(into.layout), choice, id)]) };
      const result = await changeWidget(
        data,
        signIn,
        { ...target, requestId: randomUUID(), ...edit },
        current,
      );
      if (!current() || result.status === "closed") return;
      if (result.status === "removed") {
        haptics.tick();
        setPlaced(null);
        return;
      }
      const after = read();
      if (!before && matches(target, after) && result.status !== "refused") {
        const original = result.status === "added" ? result.original : undefined;
        const card =
          original ??
          (await existingCard(signIn.client, data.workspaceId, after, record.key, current));
        if (!current()) return;
        if (card) {
          haptics.tick();
          if (placed?.card.id !== card.id || !matches(placed.target, after))
            setPlaced({ target, card, canUndo: !!original });
          return;
        }
      }
      setProblem(
        before
          ? words.undoUnconfirmed
          : result.status === "refused"
            ? words.addRefused(title)
            : words.checkPlacement,
      );
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  const pick = async () => {
    const active = showing();
    if (!active() || busy.current || picking.current) return;
    picking.current = true;
    const index = await choose({
      title: words.addToCanvas,
      message: words.recordPlacement,
      menu: true,
      options: choices.map((c) => ({ label: c.layout.title })),
    });
    if (!active()) return;
    picking.current = false;
    const selected = index === null ? null : choices[index];
    if (selected) await save(selected);
  };

  return (
    <View>
      <View style={styles.row}>
        <ActionPill
          label={words.addToCanvas}
          onPress={() => void pick()}
          disabled={!choices.length}
          busy={saving}
        />
        {saving ? <ActivityIndicator accessibilityLabel={collectionWords.saving} /> : null}
        {confirmed ? (
          <>
            <Text accessibilityRole="alert" style={[styles.status, { color: theme.muted }]}>
              {words.recordOnCanvas(canvas.layout.title)}
            </Text>
            {placed.canUndo ? (
              <ActionPill
                label={confirmWords.undo}
                disabled={saving}
                onPress={() => void save(canvas, placed.card)}
              />
            ) : null}
          </>
        ) : null}
      </View>
      {problem ? (
        <Text accessibilityRole="alert" style={{ color: theme.danger }}>
          {problem}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { minHeight: TOUCH, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 },
  status: { fontSize: 17, flexShrink: 1 },
});
