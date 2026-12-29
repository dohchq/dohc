import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import {
  meetsEnginePathBounds,
  validateUserWritePath,
} from "@dohc/workspace-contracts/workspace-paths";
import { useLayoutEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSignIn } from "../account/AccountProvider";
import { useBackCloses } from "../backCloses";
import { ChevronDown, ChevronRight, FileText } from "../icons";
import { RipplePressable } from "../RipplePressable";
import type { SignIn } from "../server/account";
import { requestGenerations } from "../server/client";
import { readLane } from "../server/readLane";
import { readPage, type ChatAttachment } from "../server/workspaceReads";
import { useTheme } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { ActionPill } from "./ActionPill";
import type { EvidenceScope } from "./decisionStack";

type Page = { key: string; path: string; objectId: string | null };

function pagesOf(attachments: readonly ChatAttachment[]) {
  const pages = new Map<string, Page>();
  for (const { pathHint: path, objectId } of attachments) {
    if (!path || liveDocumentKindForPath(path) !== "richdoc" || !meetsEnginePathBounds(path))
      continue;
    const checked = validateUserWritePath(path);
    if (!checked.ok || checked.normalized !== path) continue;
    const key = JSON.stringify([path, objectId]);
    pages.set(key, { key, path, objectId: objectId?.trim() ? objectId : null });
  }
  return [...pages.values()].sort((a, b) =>
    a.path.localeCompare(b.path, undefined, { numeric: true }),
  );
}

// Keep native text layout bounded even for a page near the editor limit. Don't split a surrogate pair.
const PART = 4096;
function boundary(text: string, at: number) {
  return at > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(at)) ? at - 1 : at;
}

function Preview({
  scope: { workspaceId, asOf },
  path,
  objectId,
  signIn,
}: {
  scope: EvidenceScope;
  path: string;
  objectId: string;
  signIn: SignIn;
}) {
  const theme = useTheme();
  const [reads] = useState(() => requestGenerations());
  const [attempt, retry] = useState(0);
  const [part, turn] = useState(0);
  const [height, remember] = useState(0);
  const [result, setResult] = useState<{ asOf: number; markdown: string | null }>();
  useLayoutEffect(() => {
    if (!signIn.isCurrent()) return;
    const { id, signal } = reads.nextAbortable();
    const show = (markdown: string | null) => {
      if (reads.isLatest(id) && signIn.isCurrent()) setResult({ asOf, markdown });
    };
    // Attachments name an object, not a revision. Never use the editor, a private draft or a cached last read.
    void readLane(signIn)
      .screen(() => readPage(signIn.client, workspaceId, path, signal), true)
      .then(
        ({ value }) =>
          show(value.kind === "page" && value.objectId === objectId ? value.markdown : null),
        () => show(null),
      );
    return reads.abort;
  }, [reads, signIn, workspaceId, path, objectId, asOf, attempt]);
  const text = result?.asOf === asOf ? result.markdown : undefined;
  const last = result?.markdown ? Math.ceil(result.markdown.length / PART) - 1 : 0;
  const current = Math.min(part, last);
  return (
    <View style={styles.preview}>
      {text === null ? (
        <View accessibilityLiveRegion="polite" style={styles.actions}>
          <Text style={[styles.body, { color: theme.muted }]}>{chatWords.workLinkUnavailable}</Text>
          <ActionPill
            label={noticesWords.tryAgain}
            onPress={() => {
              setResult(undefined);
              retry((n) => n + 1);
            }}
          />
        </View>
      ) : (
        <>
          <Text style={[styles.caption, { color: theme.muted }]}>
            {text === undefined ? documentWords.loading : chatWords.currentPage}
          </Text>
          {/* During a list recheck keep the native scroll position and the field below still, without showing stale text. */}
          <ScrollView
            key={current}
            nestedScrollEnabled
            style={styles.scroll}
            scrollEnabled={text !== undefined}
            onContentSizeChange={(_, h) => {
              if (text !== undefined) remember(h);
            }}
          >
            {text === undefined ? (
              <View style={{ height }} />
            ) : (
              <Text style={[styles.body, { color: theme.ink }]}>
                {text
                  ? text.slice(boundary(text, current * PART), boundary(text, (current + 1) * PART))
                  : chatWords.emptyPage}
              </Text>
            )}
          </ScrollView>
          {last > 0 ? (
            <View style={styles.actions}>
              <ActionPill
                label={sharingWords.previousPage}
                disabled={text === undefined || !current}
                onPress={() => turn(current - 1)}
              />
              <ActionPill
                label={sharingWords.nextPage}
                disabled={text === undefined || current === last}
                onPress={() => turn(current + 1)}
              />
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

/** Only the page the owner opens is read. Inspection has no access to the choice or note. */
export function QuestionPages({
  scope,
  attachments,
}: {
  scope: EvidenceScope;
  attachments: readonly ChatAttachment[];
}) {
  const theme = useTheme();
  const signIn = useSignIn();
  const pages = useMemo(() => pagesOf(attachments), [attachments]);
  const [selected, select] = useState<{ signIn: SignIn; workspaceId: string; key: string }>();
  const active =
    selected?.signIn === signIn && selected.workspaceId === scope.workspaceId
      ? pages.find((page) => page.key === selected.key)
      : undefined;
  useBackCloses(!!active, () => select(undefined));
  if (!pages.length || !signIn.isCurrent()) return null;
  return (
    <View style={[styles.panel, { backgroundColor: theme.panel }]}>
      {pages.map(({ key, path, objectId }) => {
        const expanded = active?.key === key;
        const Chevron = expanded ? ChevronDown : ChevronRight;
        return (
          <RipplePressable
            key={key}
            radius={12}
            accessibilityRole="button"
            accessibilityLabel={path}
            accessibilityState={{ expanded, disabled: !objectId }}
            disabled={!objectId}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.row,
              expanded && { backgroundColor: theme.panel2 },
              pressFill(theme, pressed),
            ]}
            onPress={() => {
              void KeyboardController.dismiss();
              select(expanded ? undefined : { signIn, workspaceId: scope.workspaceId, key });
            }}
          >
            <FileText size={18} color={theme.muted} />
            <Text
              style={[styles.title, { color: theme.ink }]}
              numberOfLines={2}
              ellipsizeMode="middle"
            >
              {path}
            </Text>
            {objectId ? (
              <Chevron size={16} color={theme.muted} />
            ) : (
              <Text style={[styles.caption, { color: theme.muted }]}>
                {chatWords.workLinkUnavailable}
              </Text>
            )}
          </RipplePressable>
        );
      })}
      {active?.objectId ? (
        <Preview
          key={active.key}
          scope={scope}
          signIn={signIn}
          path={active.path}
          objectId={active.objectId}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderRadius: 12 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: TOUCH,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
  },
  title: { flex: 1, fontSize: 15, fontWeight: "600" },
  caption: { fontSize: 14, flexShrink: 1 },
  body: { fontSize: 17, lineHeight: 22 },
  preview: { padding: 12, gap: 8 },
  scroll: { maxHeight: 260 },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
  },
});
