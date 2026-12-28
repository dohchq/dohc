import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import type { decisionImages } from "@dohc/workspace-contracts/canvas";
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
import { useBackCloses } from "../backCloses";
import { useHoldsLinks } from "../captureLink";
import { ZoomableImage } from "../files/ZoomableImage";
import { ZoomIn, ZoomOut } from "../icons";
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

type Picture = { path: string; objectId: string | null; name: string; option?: string };

const pictureTitle = ({ option, name }: Picture) => (option ? `${option}. ${name}` : name);

function picturesOf(
  attachments: readonly ChatAttachment[],
  frames?: ReturnType<typeof decisionImages>,
) {
  const pictures: Picture[] = [];
  const names = new Set<string>();
  const repeated = new Set<string>();
  const files: readonly (ChatAttachment & { option?: string })[] =
    frames?.map(({ path, objectId, option }) => ({ pathHint: path, objectId, option })) ??
    attachments;
  for (const { pathHint: path, objectId, option } of files) {
    if (!path || !isPictureName(path) || !meetsEnginePathBounds(path)) continue;
    const checked = validateUserWritePath(path);
    if (!checked.ok || checked.normalized !== path) continue;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (names.has(name)) repeated.add(name);
    names.add(name);
    pictures.push({ path, objectId, name, option });
  }
  // Files attached together can arrive in random ID order. Let authors name the sequence.
  if (!frames) pictures.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  for (const picture of pictures) if (repeated.has(picture.name)) picture.name = picture.path;
  return pictures;
}

type Kept = NonNullable<Awaited<ReturnType<typeof writeCachedBinary>>> & { etag: string | null };

/** The ordinary chat cache can fall back to an offline copy. Here even a kept picture needs
 * a fresh success for the exact object on each confirmed list. Keep it only while on screen. */
function usePicture({ workspaceId, asOf }: EvidenceScope, picture: Picture | undefined) {
  const { path, objectId } = picture ?? { path: "", objectId: null };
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

type ReadPicture = ReturnType<typeof usePicture>;

function Thumbnail({
  picture,
  read,
  expanded,
  compact,
  onPress,
}: {
  picture: Picture;
  read: ReadPicture;
  expanded?: boolean;
  compact?: boolean;
  onPress(): void;
}) {
  const theme = useTheme();
  const { name, objectId, option } = picture;
  const { uri, failed, retry } = read;
  const Zoom = expanded ? ZoomOut : ZoomIn;
  const label = (
    <>
      {option ? <Text style={[styles.option, { color: theme.ink }]}>{option}</Text> : null}
      <View style={styles.caption}>
        <Text style={[styles.label, { color: theme.ink }]} numberOfLines={2} ellipsizeMode="middle">
          {name}
        </Text>
        {uri && expanded !== undefined ? <Zoom size={16} color={theme.muted} /> : null}
      </View>
    </>
  );
  return (
    <View
      style={[
        styles.tile,
        { backgroundColor: theme.panel, borderColor: expanded ? theme.ink : "transparent" },
      ]}
    >
      {uri ? (
        <RipplePressable
          radius={12}
          accessibilityRole="imagebutton"
          accessibilityLabel={
            expanded === undefined
              ? workspaceWords.openFile(name)
              : expanded
                ? chatWords.closePicturePreview(pictureTitle(picture))
                : chatWords.previewPicture(pictureTitle(picture))
          }
          accessibilityState={{ expanded }}
          android_ripple={ripple(theme)}
          style={({ pressed }) => [styles.content, pressOpacity(pressed)]}
          onPress={() => {
            void KeyboardController.dismiss();
            onPress();
          }}
        >
          <Image
            source={{ uri }}
            resizeMode="contain"
            resizeMethod="resize"
            onError={failed}
            style={[styles.image, compact && styles.small]}
          />
          {label}
        </RipplePressable>
      ) : (
        <View style={styles.content}>
          <View style={[styles.placeholder, compact && styles.smallPlaceholder]}>
            {uri === undefined ? (
              <Text style={[styles.label, { color: theme.muted }]}>{documentWords.loading}</Text>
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
    </View>
  );
}

function Tile({ scope, picture }: { scope: EvidenceScope; picture: Picture }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { name } = picture;
  const read = usePicture(scope, picture);
  const { uri, failed } = read;
  const [expanded, expand] = useState(false);
  useLayoutEffect(() => {
    if (uri === null) expand(false);
  }, [uri]);
  useHoldsLinks(expanded && uri !== null);
  return (
    <>
      <Thumbnail picture={picture} read={read} onPress={() => expand(true)} />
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
              <Text
                style={[styles.label, { color: theme.ink }]}
                numberOfLines={2}
                ellipsizeMode="middle"
              >
                {name}
              </Text>
              <ActionPill label={documentWords.close} onPress={() => expand(false)} />
            </View>
            {uri ? (
              <ZoomableImage uri={uri} title={name} onError={failed} />
            ) : (
              <Text style={[styles.label, { color: theme.muted }]}>{documentWords.loading}</Text>
            )}
          </GestureHandlerRootView>
        </Modal>
      ) : null}
    </>
  );
}

/** Keep both reads mounted while switching. Inspection has no access to the poll draft. */
function PicturePair({ scope, pictures }: { scope: EvidenceScope; pictures: readonly Picture[] }) {
  const theme = useTheme();
  const reads = [usePicture(scope, pictures[0]), usePicture(scope, pictures[1])];
  const [index, inspect] = useState<number | null>(null);
  const read = index === null ? null : reads[index];
  const active = index === null ? null : pictures[index];
  useBackCloses(index !== null, () => inspect(null));
  useLayoutEffect(() => {
    if (read?.uri === null) inspect(null);
  }, [read?.uri]);
  return (
    <>
      {pictures.length === 2 ? (
        <Text accessibilityRole="header" style={[styles.heading, { color: theme.muted }]}>
          {chatWords.comparePictures}
        </Text>
      ) : null}
      {active && read ? (
        <View style={[styles.inspector, { backgroundColor: theme.panel }]}>
          <View style={styles.preview}>
            {read.uri ? (
              <ZoomableImage
                key={read.uri}
                uri={read.uri}
                title={pictureTitle(active)}
                onError={read.failed}
              />
            ) : (
              <Text style={[styles.label, { color: theme.muted }]}>{documentWords.loading}</Text>
            )}
          </View>
          <Text style={[styles.previewName, { color: theme.ink }]} accessibilityLiveRegion="polite">
            {pictureTitle(active)}
          </Text>
        </View>
      ) : null}
      <View style={styles.pair}>
        {pictures.map((picture, i) => (
          <Thumbnail
            key={i}
            picture={picture}
            read={reads[i]!}
            compact={index !== null}
            expanded={index === i}
            onPress={() => inspect(i === index ? null : i)}
          />
        ))}
      </View>
    </>
  );
}

/** Only the visible pair transfers. An attachment's position never implies a poll selection. */
export function QuestionPictures({
  scope,
  attachments,
  compare,
  frames,
}: {
  scope: EvidenceScope;
  attachments: readonly ChatAttachment[];
  compare?: boolean;
  frames?: ReturnType<typeof decisionImages>;
}) {
  const [page, setPage] = useState(0);
  const pictures = useMemo(() => picturesOf(attachments, frames), [attachments, frames]);
  if (!pictures.length) return null;
  const last = Math.ceil(pictures.length / 2) - 1;
  const current = Math.min(page, last);
  const visible = pictures.slice(current * 2, current * 2 + 2);
  return (
    <>
      {compare ? (
        <PicturePair
          key={JSON.stringify([scope.workspaceId, visible])}
          scope={scope}
          pictures={visible}
        />
      ) : (
        <View style={styles.pair}>
          {visible.map((picture, index) => (
            <Tile
              key={JSON.stringify([scope.workspaceId, picture.path, picture.objectId, index])}
              scope={scope}
              picture={picture}
            />
          ))}
        </View>
      )}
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
  heading: { fontSize: 15, fontWeight: "600" },
  inspector: { borderRadius: 12, overflow: "hidden" },
  preview: { width: "100%", aspectRatio: 1, maxHeight: 420, justifyContent: "center" },
  previewName: { fontSize: 15, textAlign: "center", padding: 8 },
  caption: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 },
  option: { fontSize: 17, fontWeight: "600", textAlign: "center" },
  small: { height: 48 },
  smallPlaceholder: { minHeight: 48 },
  pair: { flexDirection: "row", gap: 8, marginVertical: 4 },
  tile: { flex: 1, borderRadius: 12, borderWidth: 1 },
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
