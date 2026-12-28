import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import {
  meetsEnginePathBounds,
  validateUserWritePath,
} from "@dohc/workspace-contracts/workspace-paths";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Modal, StyleSheet, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../account/AccountProvider";
import { useHoldsLinks } from "../captureLink";
import { ZoomableImage } from "../files/ZoomableImage";
import { RipplePressable } from "../RipplePressable";
import type { SignIn } from "../server/account";
import { segment } from "../server/api";
import {
  isPictureName,
  MAX_WORKSPACE_UPLOAD_BYTES,
  writeCachedBinary,
} from "../server/binaryFiles";
import { requestGenerations } from "../server/client";
import type { ChatAttachment } from "../server/workspaceReads";
import { useTheme } from "../theme";
import { pressOpacity, ripple } from "../touch";
import { ActionPill } from "./ActionPill";
import type { EvidenceScope } from "./decisionStack";

type Picture = { path: string; objectId: string | null; name: string };

function picturesOf(attachments: readonly ChatAttachment[]) {
  const pictures: Picture[] = [];
  const names = new Set<string>();
  const repeated = new Set<string>();
  for (const { pathHint: path, objectId } of attachments) {
    if (!path || !isPictureName(path) || !meetsEnginePathBounds(path)) continue;
    const checked = validateUserWritePath(path);
    if (!checked.ok || checked.normalized !== path) continue;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (names.has(name)) repeated.add(name);
    names.add(name);
    pictures.push({ path, objectId, name });
  }
  // Files attached together can arrive in random ID order. Let authors name the sequence.
  pictures.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const picture of pictures) if (repeated.has(picture.name)) picture.name = picture.path;
  return pictures;
}

type Kept = NonNullable<Awaited<ReturnType<typeof writeCachedBinary>>> & { etag: string | null };

/** The ordinary chat cache can fall back to an offline copy. Here even a kept picture needs
 * a fresh success for the exact object on each confirmed list. Keep it only while on screen. */
function usePicture({ workspaceId, asOf }: EvidenceScope, { path, objectId }: Picture) {
  const signIn = useSignIn();
  const [reads] = useState(() => requestGenerations());
  const kept = useRef<Kept | null>(null);
  const [attempt, retry] = useState(0);
  const [answer, setAnswer] = useState<{
    signIn: SignIn;
    asOf: number;
    id: number;
    uri: string | null;
  }>();
  useLayoutEffect(
    () => () => {
      kept.current?.remove();
      kept.current = null;
    },
    [signIn, workspaceId, path, objectId],
  );
  useLayoutEffect(() => {
    if (!signIn.isCurrent() || !objectId) return;
    const { id, signal } = reads.nextAbortable();
    const current = () => reads.isLatest(id) && signIn.isCurrent();
    const fail = () => {
      if (!current()) return;
      kept.current?.remove();
      kept.current = null;
      setAnswer({ signIn, asOf, id, uri: null });
    };
    const read = async () => {
      const previous = kept.current;
      const result = await signIn.client.bytesConditional(
        "GET",
        `/sync/${segment(workspaceId)}/ops/fileBytes?path=${encodeURIComponent(path)}&expectedObjectId=${encodeURIComponent(objectId)}`,
        undefined,
        { signal, maxBytes: MAX_WORKSPACE_UPLOAD_BYTES, ifNoneMatch: previous?.etag },
      );
      if (!current()) return;
      if (result.notModified) {
        if (previous?.file.exists && previous.etag === result.etag)
          setAnswer({ signIn, asOf, id, uri: previous.uri });
        else fail();
        return;
      }
      const file = await writeCachedBinary(path, result.value);
      if (!file || !current() || file.file.size !== result.value.byteLength) {
        file?.remove();
        fail();
        return;
      }
      previous?.remove();
      kept.current = { ...file, etag: result.etag };
      setAnswer({ signIn, asOf, id, uri: file.uri });
    };
    void read().catch(fail);
    return reads.abort;
  }, [signIn, workspaceId, path, objectId, reads, asOf, attempt]);
  const shown = answer?.signIn === signIn && answer.asOf === asOf && signIn.isCurrent();
  return {
    uri: !objectId ? null : shown ? answer.uri : undefined,
    failed() {
      if (!shown || !reads.isLatest(answer.id) || answer.uri !== kept.current?.uri) return;
      kept.current.remove();
      kept.current = null;
      setAnswer({ ...answer, uri: null });
    },
    retry() {
      setAnswer(undefined);
      retry((count) => count + 1);
    },
  };
}

function Tile({ scope, picture }: { scope: EvidenceScope; picture: Picture }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { name, objectId } = picture;
  const { uri, failed, retry } = usePicture(scope, picture);
  const [expanded, expand] = useState(false);
  useLayoutEffect(() => {
    if (uri === null) expand(false);
  }, [uri]);
  useHoldsLinks(expanded && uri !== null);
  const label = (
    <Text style={[styles.label, { color: theme.ink }]} numberOfLines={2} ellipsizeMode="middle">
      {name}
    </Text>
  );
  const loading = (
    <Text style={[styles.label, { color: theme.muted }]}>{documentWords.loading}</Text>
  );
  return (
    <View style={[styles.tile, { backgroundColor: theme.panel }]}>
      {uri ? (
        <RipplePressable
          radius={12}
          accessibilityRole="imagebutton"
          accessibilityLabel={workspaceWords.openFile(name)}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.content, pressOpacity(pressed)]}
          onPress={() => {
            void KeyboardController.dismiss();
            expand(true);
          }}
        >
          <Image
            source={{ uri }}
            resizeMode="contain"
            resizeMethod="resize"
            onError={failed}
            style={styles.image}
          />
          {label}
        </RipplePressable>
      ) : (
        <View style={styles.content}>
          <View style={styles.placeholder}>
            {uri === undefined ? (
              loading
            ) : (
              <>
                <Text style={[styles.label, { color: theme.muted }]}>
                  {chatWords.workLinkUnavailable}
                </Text>
                {objectId ? <ActionPill label={noticesWords.tryAgain} onPress={retry} /> : null}
              </>
            )}
          </View>
          {label}
        </View>
      )}
      {expanded && uri !== null ? (
        <Modal
          visible
          onRequestClose={() => expand(false)}
          statusBarTranslucent
          navigationBarTranslucent
        >
          <GestureHandlerRootView
            style={{
              flex: 1,
              backgroundColor: theme.bg,
              paddingTop: insets.top,
              paddingBottom: insets.bottom,
              paddingLeft: insets.left,
              paddingRight: insets.right,
            }}
          >
            <View style={styles.header}>
              {label}
              <ActionPill label={documentWords.close} onPress={() => expand(false)} />
            </View>
            {uri ? <ZoomableImage uri={uri} title={name} onError={failed} /> : loading}
          </GestureHandlerRootView>
        </Modal>
      ) : null}
    </View>
  );
}

/** Only the visible pair transfers. An attachment's position never implies a poll selection. */
export function QuestionPictures({
  scope,
  attachments,
}: {
  scope: EvidenceScope;
  attachments: readonly ChatAttachment[];
}) {
  const [page, setPage] = useState(0);
  const pictures = useMemo(() => picturesOf(attachments), [attachments]);
  if (!pictures.length) return null;
  const last = Math.ceil(pictures.length / 2) - 1;
  const current = Math.min(page, last);
  return (
    <>
      <View style={styles.pair}>
        {pictures.slice(current * 2, current * 2 + 2).map((picture, index) => (
          <Tile
            key={JSON.stringify([scope.workspaceId, picture.path, picture.objectId, index])}
            scope={scope}
            picture={picture}
          />
        ))}
      </View>
      {last > 0 ? (
        <View style={styles.header}>
          <ActionPill
            label={sharingWords.previousPage}
            disabled={current === 0}
            onPress={() => setPage(current - 1)}
          />
          <ActionPill
            label={sharingWords.nextPage}
            disabled={current === last}
            onPress={() => setPage(current + 1)}
          />
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  pair: { flexDirection: "row", gap: 8, marginVertical: 4 },
  tile: { flex: 1, borderRadius: 12 },
  content: { gap: 6, padding: 8 },
  image: { height: 120, width: "100%" },
  placeholder: { minHeight: 120, gap: 8, alignItems: "center", justifyContent: "center" },
  label: { flexShrink: 1, fontSize: 15, fontWeight: "600", textAlign: "center" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: 12,
    gap: 8,
  },
});
