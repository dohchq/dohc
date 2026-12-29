import type { ServerProblemKind } from "@dohc/interface-words/account";
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { File } from "expo-file-system";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useLayoutEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { PortalHost } from "react-native-teleport";
import { PageScrollTop } from "../../modules/page-scroll-top";
import { useAccountStores, useSignIn } from "../account/AccountProvider";
import { copyText, useCopiedMark } from "../copy";
import { pageTitle } from "../home/homeModel";
import { ActionPill } from "../notices/ActionPill";
import { shownProblem } from "../server/client";
import { newFileRequestId } from "../server/fileWrites";
import { fetchPageVersion } from "../server/pageVersions";
import { createPictureCache } from "../server/pictureFiles";
import type { WorkspaceData } from "../server/workspaceData";
import { useTheme } from "../theme";
import { useLatest } from "../useLatest";
import { useMounted } from "../useMounted";
import { routeParam } from "../workspace/fileRoute";
import { ScreenFailure } from "../workspace/ListStates";
import { useProblemText } from "../workspace/useView";
import { cachedEditorHtmlUri, editorHtmlUri, isOutOfSpace } from "./editorFile";
import { editorHost, editorPool, type TakenEditor } from "./editorPool";
import { createPageImages } from "./pageImages";
import { PageLoading, pageStyles, Strip } from "./pageParts";
import { pageScript } from "./pageScript";
import { useVersionRestore, versionTime } from "./useVersionRestore";

type Params = Partial<
  Record<"workspace" | "path" | "objectId" | "moment" | "head" | "saved", string>
>;

/** One earlier version of a page, as the page shows it but read-only, with Restore. */
export function PageVersion() {
  const { workspace, path, objectId, moment, head, saved } = useLocalSearchParams<Params>();
  const { data } = useAccountStores();
  const savedAtMs = Number(saved);
  if (
    !path ||
    !objectId ||
    !moment ||
    !head ||
    !Number.isFinite(savedAtMs) ||
    !data ||
    data.workspaceId !== workspace
  )
    return <ScreenFailure text={documentWords.noLongerAvailable} />;
  return (
    <VersionScreen
      key={JSON.stringify([data.instance, workspace, path, objectId, moment, head])}
      data={data}
      version={{ path, objectId, momentId: moment, expectedHeadMomentId: head, savedAtMs }}
    />
  );
}

type Shown =
  | { readonly kind: "loading" }
  | { readonly kind: "text"; readonly markdown: string }
  | { readonly kind: "gone"; readonly text: string }
  | { readonly kind: "failed"; readonly problem: ServerProblemKind };

function VersionScreen({
  data,
  version,
}: {
  data: WorkspaceData;
  version: {
    readonly path: string;
    readonly objectId: string;
    readonly momentId: string;
    readonly expectedHeadMomentId: string;
    readonly savedAtMs: number;
  };
}) {
  const { path, objectId, momentId, savedAtMs } = version;
  const theme = useTheme();
  const router = useRouter();
  const signIn = useSignIn();
  const problemText = useProblemText();
  const restoreVersion = useVersionRestore();
  const { workspaceId } = data;
  const [shown, setShown] = useState<Shown>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const closing = new AbortController();
    const { signal } = closing;
    setShown({ kind: "loading" });
    fetchPageVersion(signIn.client, workspaceId, { path, objectId }, momentId, signal).then(
      (found) => {
        if (signal.aborted || !signIn.isCurrent()) return;
        setShown(
          typeof found === "string"
            ? {
                kind: "gone",
                text:
                  found === "not-found"
                    ? documentWords.refusedMissing
                    : documentWords.versionUnavailable,
              }
            : { kind: "text", markdown: found.markdown },
        );
      },
      (error: unknown) => {
        const problem = shownProblem(error);
        if (!signal.aborted && signIn.isCurrent() && problem) setShown({ kind: "failed", problem });
      },
    );
    return () => closing.abort();
  }, [signIn, workspaceId, path, objectId, momentId, attempt]);

  const mounted = useMounted();
  const focused = useLatest(useIsFocused());
  const [requestId] = useState(newFileRequestId);
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState(false);
  const [copied, markCopied] = useCopiedMark();
  const [refused, setRefused] = useState<{ text: string; retry: boolean } | null>(null);
  const restore = async () => {
    if (!focused.current || restoring || restored || refused?.retry === false) return;
    setRestoring(true);
    setRefused(null);
    const outcome = await restoreVersion(data, { ...version, requestId });
    if (!mounted.current) return;
    setRestoring(false);
    // A notification can open another screen while the page refreshes.
    // Keep this version readable without dismissing that screen or replaying Restore.
    if (outcome.kind === "restored") {
      setRestored(true);
      if (focused.current) router.dismiss(2);
    } else if (outcome.kind === "changed") {
      setRefused({ text: documentWords.versionChanged, retry: false });
      if (!focused.current) return;
      router.dismissTo({
        pathname: "/page-versions",
        params: {
          workspace: routeParam(workspaceId),
          path: routeParam(path),
          objectId: routeParam(objectId),
          changed: requestId,
        },
      });
    } else if (outcome.kind === "failed") setRefused(outcome);
  };

  return (
    <View style={[styles.fill, { backgroundColor: theme.bg }]}>
      <Stack.Screen options={{ title: versionTime(savedAtMs) }} />
      {shown.kind === "gone" ? (
        <ScreenFailure text={shown.text} />
      ) : shown.kind === "failed" ? (
        <ScreenFailure
          text={documentWords.couldntRead}
          cause={problemText(shown.problem)}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : shown.kind === "loading" ? (
        <PageLoading theme={theme} />
      ) : (
        <>
          {refused ? <Strip theme={theme} icon="failed" text={refused.text} /> : null}
          <View style={[styles.bar, { borderColor: theme.line }]}>
            <ActionPill
              label={copied ? documentWords.copied : documentWords.copyAsMarkdown}
              onPress={() => {
                copyText(shown.markdown);
                markCopied();
              }}
            />
            <ActionPill
              label={restored ? documentWords.versionRestored : confirmWords.restore}
              disabled={restored || refused?.retry === false}
              busy={restoring}
              accessibilityLabel={
                restored
                  ? documentWords.restoredVersion(versionTime(savedAtMs))
                  : `${confirmWords.restore}: ${versionTime(savedAtMs)}`
              }
              onPress={() => void restore()}
            />
          </View>
          <ReadOnlyPage data={data} path={path} markdown={shown.markdown} />
        </>
      )}
    </View>
  );
}

/** A page's text in the web view a page uses, without a session: nothing in it can be edited. */
function ReadOnlyPage({
  data,
  path,
  markdown,
}: {
  data: WorkspaceData;
  path: string;
  markdown: string;
}) {
  const theme = useTheme();
  const signIn = useSignIn();
  const focused = useIsFocused();
  const [uri, setUri] = useState<string | null>(() => cachedEditorHtmlUri());
  const [lost, setLost] = useState<false | "failed" | "noSpace">(false);
  const [attempt, setAttempt] = useState(0);
  const [editor, setEditor] = useState<number | null>(null);
  const [painted, setPainted] = useState(false);
  useEffect(() => {
    let current = true;
    editorHtmlUri().then(
      (found) => {
        if (current) setUri(found);
      },
      (error: unknown) => {
        if (current) setLost(isOutOfSpace(error) ? "noSpace" : "failed");
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);
  useLayoutEffect(() => {
    if (uri === null || lost) return;
    let taken: TakenEditor | null = null;
    let given = false;
    const pictures = createPictureCache(signIn, data);
    const images = createPageImages({
      path,
      data,
      isCurrent: () => signIn.isCurrent(),
      read: (file) => pictures.picture(file).then((found) => new File(found).base64()),
      reply: (_to, message) =>
        taken?.injectJavaScript(`window.__dohcImage?.(${JSON.stringify(message)}); true;`),
    });
    const give = () => {
      if (given || !taken) return;
      given = true;
      taken.injectJavaScript(pageScript({ title: pageTitle(path), markdown }));
    };
    taken = editorPool.take(uri, {
      message(raw) {
        let message: unknown;
        try {
          message = JSON.parse(raw);
        } catch {
          return;
        }
        if (typeof message !== "object" || message === null || !("kind" in message)) return;
        if (message.kind === "started") give();
        if (message.kind === "painted") {
          setPainted(true);
          taken?.painted();
        }
        if (message.kind === "fontsFailed") setLost("failed");
        if (
          message.kind === "image" &&
          "token" in message &&
          typeof message.token === "string" &&
          "src" in message &&
          typeof message.src === "string"
        )
          images.ask(0, message.token, message.src);
      },
      lost: () => setLost("failed"),
    });
    setEditor(taken.id);
    if (taken.started) give();
    return () => {
      taken?.release();
      images.close();
      pictures.close();
      setEditor(null);
      setPainted(false);
    };
  }, [uri, lost, signIn, data, path, markdown]);
  if (lost)
    return (
      <ScreenFailure
        text={documentWords.couldntOpen}
        cause={lost === "noSpace" ? documentWords.notEnoughStorage : undefined}
        onRetry={() => {
          setLost(false);
          setAttempt((n) => n + 1);
        }}
      />
    );
  return (
    <View style={styles.fill}>
      {editor === null ? null : (
        <PageScrollTop key={editor} active={focused} ready={painted} style={pageStyles.web}>
          <PortalHost name={editorHost(editor)} style={pageStyles.web} />
        </PageScrollTop>
      )}
      {painted ? null : <PageLoading theme={theme} />}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
});
