import { documentWords } from "@dohc/interface-words/documents";
import { sharingWords } from "@dohc/interface-words/sharing";
import { workspaceWords } from "@dohc/interface-words/workspace";
import type { File } from "expo-file-system";
import { Stack, useLocalSearchParams } from "expo-router";
import { ExternalLink, File as FileIcon, Link2, Share as ShareIcon } from "../icons";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { HeaderButton } from "../AndroidHeader";
import { useShowToast } from "../notices/Toast";
import {
  classifyFilePreview,
  downloadCollectionAttachment,
  downloadWorkspaceFile,
  formatByteSize,
  isPictureName,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  writeCachedBinary,
  type FilePreview,
} from "../server/binaryFiles";
import { ServerError, shownProblem } from "../server/client";
import { pictureFiles } from "../server/pictureFiles";
import { offerFileShareLink } from "../server/phoneShareLinks";
import { views } from "../server/workspaceData";
import { useTheme } from "../theme";
import { RipplePressable } from "../RipplePressable";
import { pressFill, pressOpacity, ripple, TOUCH } from "../touch";
import { ScreenFailure } from "../workspace/ListStates";
import { useFeed, useProblemText, useView } from "../workspace/useView";
import { CsvTable } from "./CsvTable";
import { parseCsv } from "./csvParse";
import { ZoomableImage } from "./ZoomableImage";
import { SpringPressable, WIDE_GIVE } from "../SpringPressable";

type Loaded = {
  uri: string;
  file: File;
  remove(): void;
  size: number;
  preview: FilePreview;
  pinnedObjectId?: string | null;
};
type State =
  | { status: "loading" }
  | { status: "ready"; loaded: Loaded }
  | { status: "missing" }
  | { status: "too-large" }
  | { status: "failed"; cause: ReturnType<typeof shownProblem> };

/** Starts afresh with each opened workspace, so nothing read in the last one shows before the server answers again. */
export function FileViewerScreen() {
  const { data } = useAccountStores();
  return <FileViewer key={data?.instance ?? "none"} />;
}

function FileViewer() {
  const params = useLocalSearchParams<{
    path?: string | string[];
    workspace?: string | string[];
    instance?: string;
    objectId?: string;
    datasetId?: string;
    tableId?: string;
    recordId?: string;
    recordIdNum?: string;
    fieldId?: string;
    fileId?: string;
    name?: string;
  }>();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const signIn = useSignIn();
  const { data } = useAccountStores();
  const problemText = useProblemText();
  const showToast = useShowToast();
  const workspaceId = data?.workspaceId ?? null;
  const expectedWorkspace = typeof params.workspace === "string" ? params.workspace : undefined;
  const elsewhere =
    (expectedWorkspace !== undefined && workspaceId !== expectedWorkspace) ||
    (params.instance !== undefined && params.instance !== String(data?.instance));
  const attachment =
    params.datasetId && params.tableId && params.fieldId && params.fileId && params.recordId
      ? {
          datasetId: params.datasetId,
          tableId: params.tableId,
          recordId: params.recordIdNum === "1" ? Number(params.recordId) : params.recordId,
          fieldId: params.fieldId,
          fileId: params.fileId,
        }
      : null;
  const paramPath = typeof params.path === "string" ? params.path : undefined;
  const filePath = !attachment && paramPath ? paramPath : null;
  const { state: filesState } = useView(
    filePath !== null && typeof params.objectId !== "string" ? views.files : null,
  );
  const awaitingObjectId =
    filePath !== null &&
    typeof params.objectId !== "string" &&
    filesState.value === null &&
    (filesState.loading || (filesState.problem === null && filesState.failures === 0));
  const title = params.name || (filePath ? filePath.slice(filePath.lastIndexOf("/") + 1) : "File");
  const [state, setState] = useState<State>({ status: "loading" });
  const [imageError, setImageError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setImageError(false);
    if (elsewhere) {
      setState({ status: "missing" });
      return;
    }
    if (!workspaceId || (!filePath && !attachment)) {
      setState({ status: "missing" });
      return;
    }
    if (awaitingObjectId) {
      setState({ status: "loading" });
      return;
    }
    const controller = new AbortController();
    let cleanup: (() => void) | null = null;
    setState({ status: "loading" });
    void (async () => {
      try {
        let loaded: Loaded | null;
        if (filePath) {
          const pinnedObjectId =
            typeof params.objectId === "string"
              ? params.objectId
              : (data?.state(views.files).value?.find((file) => file.path === filePath)?.objectId ??
                null);
          if (data && isPictureName(title)) {
            const picture = await pictureFiles.open(signIn, data, filePath, {
              signal: controller.signal,
              maxBytes: MAX_WORKSPACE_DOWNLOAD_BYTES,
              expectedObjectId: pinnedObjectId ?? undefined,
            });
            loaded = {
              ...picture,
              remove: picture.release,
              preview: { kind: "image" },
              pinnedObjectId,
            };
          } else {
            const bytes = await downloadWorkspaceFile(
              signIn.client,
              workspaceId,
              filePath,
              controller.signal,
              pinnedObjectId ?? undefined,
            );
            if (controller.signal.aborted || !signIn.isCurrent()) return;
            const cached = await writeCachedBinary(title, bytes);
            loaded = cached && {
              ...cached,
              size: bytes.byteLength,
              preview: classifyFilePreview(title, bytes),
              pinnedObjectId,
            };
          }
        } else {
          loaded = await downloadCollectionAttachment(
            signIn.client,
            workspaceId,
            attachment!,
            title,
            controller.signal,
          );
        }
        if (!loaded || controller.signal.aborted || !signIn.isCurrent()) {
          loaded?.remove();
          return;
        }
        cleanup = loaded.remove;
        setState({ status: "ready", loaded });
      } catch (error) {
        if (controller.signal.aborted || !signIn.isCurrent()) return;
        if (error instanceof ServerError && error.problem === "not-found") {
          setState({ status: "missing" });
          return;
        }
        if (error instanceof ServerError && error.status === 413) {
          setState({ status: "too-large" });
          return;
        }
        // Without a cause, the workspace stopped, or a server restore deleted its pictures on their way.
        setState({ status: "failed", cause: shownProblem(error) });
      }
    })();
    return () => {
      controller.abort();
      cleanup?.();
      cleanup = null;
    };
  }, [
    workspaceId,
    filePath,
    params.objectId,
    awaitingObjectId,
    data,
    attachment?.datasetId,
    attachment?.tableId,
    attachment?.recordId,
    attachment?.fieldId,
    attachment?.fileId,
    title,
    signIn,
    attempt,
    elsewhere,
  ]);

  const openExternal = useCallback(
    async (loaded: Loaded) => {
      try {
        if (Platform.OS === "ios") {
          await Share.share({ url: loaded.uri, title });
        } else if (loaded.preview.kind === "pdf") {
          await loaded.file.preview({ title, mimeType: "application/pdf" });
        } else {
          try {
            await loaded.file.preview({ title });
          } catch {
            await loaded.file.preview({
              title,
              mimeType: mimeTypeOf(loaded.preview),
            });
          }
        }
      } catch {
        showToast({ tone: "failure", title: workspaceWords.fileOpenFailed });
      }
    },
    [showToast, title],
  );
  const actionLabel =
    Platform.OS === "ios" ? workspaceWords.shareFile : workspaceWords.openInAnotherApp;
  // The workspace may no longer reach this phone, so nothing of it shows, as on a page or chat.
  useFeed();
  const shown: State = data?.isOpen() === false ? { status: "failed", cause: "refused" } : state;
  const loaded = !elsewhere && shown.status === "ready" ? shown.loaded : null;
  const preview = loaded?.preview;
  const table = useMemo(
    () => (preview?.kind === "csv" ? parseCsv(preview.text, preview.delimiter) : null),
    [preview],
  );
  const pinnedObjectId = loaded?.pinnedObjectId ?? null;
  const canShareLink =
    filePath !== null && !attachment && data !== null && !elsewhere && pinnedObjectId !== null;
  const shareLink = useCallback(() => {
    if (!workspaceId || !filePath || !canShareLink || !pinnedObjectId) return;
    void offerFileShareLink({
      signIn,
      workspaceId,
      path: filePath,
      subjectName: title,
      expectedObjectId: pinnedObjectId,
      isLive: () => data?.isOpen() === true,
      showToast,
    });
  }, [workspaceId, filePath, canShareLink, pinnedObjectId, signIn, data, title, showToast]);
  const options = useMemo(
    () => ({
      title: elsewhere ? "" : title,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      headerRight: loaded
        ? () =>
            Platform.OS === "android" ? (
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                {canShareLink ? (
                  <HeaderButton icon={Link2} label={sharingWords.shareLink} onPress={shareLink} />
                ) : null}
                <HeaderButton
                  icon={ExternalLink}
                  label={actionLabel}
                  onPress={() => void openExternal(loaded)}
                />
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                {canShareLink ? (
                  <SpringPressable
                    onPress={shareLink}
                    hitSlop={8}
                    android_ripple={ripple(theme, true)}
                    style={({ pressed }) => [styles.headerBtn, pressOpacity(pressed)]}
                    accessibilityRole="button"
                    accessibilityLabel={sharingWords.shareLink}
                  >
                    <Link2 size={20} color={theme.ink} strokeWidth={2} />
                  </SpringPressable>
                ) : null}
                <SpringPressable
                  onPress={() => void openExternal(loaded)}
                  hitSlop={8}
                  android_ripple={ripple(theme, true)}
                  style={({ pressed }) => [styles.headerBtn, pressOpacity(pressed)]}
                  accessibilityRole="button"
                  accessibilityLabel={actionLabel}
                >
                  <ShareIcon size={20} color={theme.ink} strokeWidth={2} />
                </SpringPressable>
              </View>
            )
        : undefined,
    }),
    [title, elsewhere, theme, loaded, actionLabel, openExternal, canShareLink, shareLink],
  );

  if (elsewhere) {
    return (
      <View style={[styles.flex, { backgroundColor: theme.bg }]}>
        <Stack.Screen options={options} />
        <ScreenFailure text={documentWords.noLongerAvailable} />
      </View>
    );
  }

  return (
    <View style={[styles.flex, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={options} />
      {shown.status === "loading" ? (
        <View style={styles.center}>
          <ActivityIndicator />
        </View>
      ) : shown.status === "missing" ? (
        <ScreenFailure text={workspaceWords.fileMissing} />
      ) : shown.status === "too-large" ? (
        <ScreenFailure text={documentWords.tooLargeToOpen} />
      ) : shown.status === "failed" ? (
        <ScreenFailure
          text={workspaceWords.fileReadFailed}
          cause={shown.cause ? problemText(shown.cause) : undefined}
          onRetry={() => {
            // A workspace that stopped has to open again first.
            if (data?.isOpen() === false) data.retry(views.files);
            else setAttempt((n) => n + 1);
          }}
        />
      ) : shown.loaded.preview.kind === "image" && !imageError ? (
        <ZoomableImage uri={shown.loaded.uri} title={title} onError={() => setImageError(true)} />
      ) : shown.loaded.preview.kind === "pdf" && Platform.OS === "ios" ? (
        <WebView
          source={{ uri: shown.loaded.uri }}
          allowingReadAccessToURL={shown.loaded.uri}
          // Keep every URL inside onShouldStartLoadWithRequest; a narrow originWhitelist triggers Linking.openURL first.
          originWhitelist={["*"]}
          javaScriptEnabled={false}
          contentInsetAdjustmentBehavior="automatic"
          onShouldStartLoadWithRequest={(req) => req.url === shown.loaded.uri}
          style={styles.flex}
        />
      ) : table ? (
        <CsvTable parsed={table} />
      ) : shown.loaded.preview.kind === "text" || shown.loaded.preview.kind === "csv" ? (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={[styles.textWrap, { paddingBottom: 16 + insets.bottom }]}
        >
          <Text selectable style={[styles.mono, { color: theme.ink }]}>
            {shown.loaded.preview.text}
          </Text>
        </ScrollView>
      ) : (
        <View style={[styles.center, { paddingBottom: 24 + insets.bottom }]}>
          <FileIcon size={40} color={theme.subtle} strokeWidth={1.6} />
          <Text style={[styles.name, { color: theme.ink }]} numberOfLines={2}>
            {title}
          </Text>
          <Text style={[styles.meta, { color: theme.muted }]}>
            {formatByteSize(shown.loaded.size)}
          </Text>
          <Text style={[styles.note, { color: theme.subtle }]}>
            {shown.loaded.preview.kind === "other" && shown.loaded.preview.reason === "too-large"
              ? workspaceWords.fileTextTooLarge
              : workspaceWords.filePreviewUnavailable}
          </Text>
          <RipplePressable
            give={WIDE_GIVE}
            radius={10}
            clipStyle={styles.openBtnWrap}
            onPress={() => void openExternal(shown.loaded)}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [
              styles.openBtn,
              { backgroundColor: theme.panel, borderColor: theme.line },
              pressFill(theme, pressed),
            ]}
            accessibilityRole="button"
          >
            <Text style={[styles.openBtnText, { color: theme.accent }]}>{actionLabel}</Text>
          </RipplePressable>
        </View>
      )}
    </View>
  );
}

function mimeTypeOf(preview: FilePreview): string {
  if (preview.kind === "csv")
    return preview.delimiter === "\t" ? "text/tab-separated-values" : "text/csv";
  return preview.kind === "text" ? "text/plain" : "application/octet-stream";
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 10 },
  headerBtn: { minHeight: TOUCH, minWidth: TOUCH, alignItems: "center", justifyContent: "center" },
  textWrap: { padding: 16 },
  mono: { fontSize: 14, lineHeight: 20, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
  name: { fontSize: 17, fontWeight: "600", textAlign: "center" },
  meta: { fontSize: 14 },
  note: { fontSize: 14, textAlign: "center" },
  openBtnWrap: { marginTop: 8 },
  openBtn: {
    minHeight: TOUCH,
    paddingHorizontal: 18,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  openBtnText: { fontSize: 16, fontWeight: "600" },
});
