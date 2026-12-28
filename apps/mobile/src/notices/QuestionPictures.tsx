import { documentWords } from "@dohc/interface-words/documents";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import type { decisionImages } from "@dohc/workspace-contracts/canvas";
import {
  meetsEnginePathBounds,
  validateUserWritePath,
} from "@dohc/workspace-contracts/workspace-paths";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image, Modal, StyleSheet, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSignIn } from "../account/AccountProvider";
import { useBackCloses } from "../backCloses";
import { useHoldsLinks } from "../captureLink";
import { ZoomableImage } from "../files/ZoomableImage";
import { haptics } from "../haptics";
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
import { PicturePager } from "./PicturePager";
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

function PictureModal({
  title,
  close,
  children,
}: {
  title: string;
  close(): void;
  children: ReactNode;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  useHoldsLinks(true);
  return (
    <Modal visible onRequestClose={close} statusBarTranslucent navigationBarTranslucent>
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
            accessibilityLiveRegion="polite"
          >
            {title}
          </Text>
          <ActionPill label={documentWords.close} onPress={close} />
        </View>
        {children}
      </GestureHandlerRootView>
    </Modal>
  );
}

function Tile({ scope, picture }: { scope: EvidenceScope; picture: Picture }) {
  const theme = useTheme();
  const { name } = picture;
  const read = usePicture(scope, picture);
  const { uri, failed } = read;
  const [expanded, expand] = useState(false);
  useLayoutEffect(() => {
    if (uri === null) expand(false);
  }, [uri]);
  return (
    <>
      <Thumbnail picture={picture} read={read} onPress={() => expand(true)} />
      {expanded && uri !== null ? (
        <PictureModal title={name} close={() => expand(false)}>
          {uri ? (
            <ZoomableImage uri={uri} title={name} onError={failed} />
          ) : (
            <Text style={[styles.label, { color: theme.muted }]}>{documentWords.loading}</Text>
          )}
        </PictureModal>
      ) : null}
    </>
  );
}

/** Keep both reads mounted while switching. Inspection has no access to the poll draft. */
function PicturePair({
  scope,
  pictures,
  onInspect,
}: {
  scope: EvidenceScope;
  pictures: readonly Picture[];
  onInspect?(open: boolean): void;
}) {
  const theme = useTheme();
  const reads = [usePicture(scope, pictures[0]), usePicture(scope, pictures[1])];
  const [index, inspect] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  const open = index !== null;
  const read = open ? reads[index] : null;
  const active = open ? pictures[index] : null;
  const close = () => {
    setFull(false);
    inspect(null);
  };
  useBackCloses(open, close);
  useLayoutEffect(() => {
    if (read?.uri === null) close();
  }, [read?.uri]);
  // A swipe on the comparison must never skip the question underneath it.
  useLayoutEffect(() => {
    if (!open || !onInspect) return;
    onInspect(true);
    return () => onInspect(false);
  }, [open, onInspect]);

  const change = (next: number) => {
    if (open && next !== index) haptics.tick();
    inspect(next);
  };
  const [first, second] = pictures.map((picture, i) => {
    const { uri, failed } = reads[i]!;
    return uri ? { uri, title: pictureTitle(picture), onError: failed } : null;
  });
  const pair = first && second ? ([first, second] as const) : null;
  const preview =
    pair && open ? (
      <PicturePager
        key={JSON.stringify([pair[0].uri, pair[1].uri])}
        pages={pair}
        index={index}
        onChange={change}
      />
    ) : active && read?.uri ? (
      <ZoomableImage uri={read.uri} title={pictureTitle(active)} onError={read.failed} />
    ) : (
      <Text style={[styles.label, { color: theme.muted }]}>{documentWords.loading}</Text>
    );
  return (
    <>
      {pictures.length === 2 && reads.every((r) => r.uri !== null) ? (
        <Text accessibilityRole="header" style={[styles.heading, { color: theme.muted }]}>
          {open && pair ? chatWords.swipeToCompare : chatWords.comparePictures}
        </Text>
      ) : null}
      {active && read ? (
        <View style={[styles.inspector, { backgroundColor: theme.panel }]}>
          <View>
            <View pointerEvents="none" style={styles.previewSize} />
            <View style={styles.preview}>{full ? null : preview}</View>
          </View>
          <View style={styles.header}>
            <Text style={[styles.label, { color: theme.ink }]} accessibilityLiveRegion="polite">
              {pictureTitle(active)}
            </Text>
            <ActionPill
              label={chatWords.fullScreen}
              disabled={!read.uri}
              onPress={() => setFull(true)}
            />
          </View>
          {full && read.uri !== null ? (
            <PictureModal title={pictureTitle(active)} close={() => setFull(false)}>
              {preview}
              {pair ? (
                <View style={styles.switch}>
                  <ActionPill
                    label={index === 0 ? chatWords.nextPicture : chatWords.previousPicture}
                    onPress={() => change(index === 0 ? 1 : 0)}
                  />
                </View>
              ) : null}
            </PictureModal>
          ) : null}
        </View>
      ) : null}
      <View style={styles.pair}>
        {pictures.map((picture, i) => (
          <Thumbnail
            key={i}
            picture={picture}
            read={reads[i]!}
            compact={open}
            expanded={index === i}
            onPress={() => (i === index ? close() : change(i))}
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
  onInspect,
  frames,
}: {
  scope: EvidenceScope;
  attachments: readonly ChatAttachment[];
  compare?: boolean;
  onInspect?(open: boolean): void;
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
          onInspect={onInspect}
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
  previewSize: { width: "100%", maxWidth: 420, aspectRatio: 1 },
  preview: { ...StyleSheet.absoluteFill, justifyContent: "center" },
  switch: { padding: 12, alignItems: "center" },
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
