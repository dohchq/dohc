import { documentWords } from "@dohc/interface-words/documents";
import { workspaceWords } from "@dohc/interface-words/workspace";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { Check, EllipsisVertical, TriangleAlert } from "../icons";
import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { PixelRatio, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Directory, File, Paths } from "expo-file-system";
import { KeyboardController, useKeyboardState } from "react-native-keyboard-controller";
import { WebView } from "react-native-webview";
import { PageScrollTop } from "../../modules/page-scroll-top";
import { HeaderButton } from "../AndroidHeader";
import { useBackCloses } from "../backCloses";
import { confirm } from "../confirm";
import { copyText, useCopiedMark } from "../copy";
import { demoMode } from "../demo";
import { DohcMark } from "../DohcMark";
import { ActionPill } from "../notices/ActionPill";
import { SyncBand } from "../notices/SyncBand";
import { useShowToast } from "../notices/Toast";
import { documentActions, exportMarkdownFile } from "./documentActions";
import { editorFolderUri, editorFontFiles, editorHtmlUri, isOutOfSpace } from "./editorFile";
import {
  editAnywayMessage,
  pageFailureAction,
  pageNotices,
  type PageHandlers,
} from "./pageNotices";
import { samplePages } from "./sample";
import { useTheme } from "../theme";
import { pressOpacity, ripple } from "../touch";
import { useLatest } from "../useLatest";
import {
  explanationOf,
  labelOf,
  Mark,
  PageLoading,
  pageStyles,
  Strip,
  type MarkKey,
} from "./pageParts";

type Failure = "couldntRead" | "couldntOpen" | "noLongerAvailable";

const demo = {
  failure:
    demoMode === "page-fail-read"
      ? ("couldntRead" as const)
      : demoMode === "page-fail-missing"
        ? ("noLongerAvailable" as const)
        : null,
  opening: demoMode === "page-opening",
  couldNotOpen: demoMode === "page-fail-open",
  deleted: demoMode === "page-deleted" || demoMode === "page-deleted-explain",
  offline: demoMode === "page-offline",
};

// A page, as on the desktop: its name in the header, then icon, title, properties and body in one scroll.
// Calm states (saved, saving) draw nothing; anything else shows a mark beside the menu, and a tap explains it.
export function SamplePage() {
  const theme = useTheme();
  const router = useRouter();
  const showToast = useShowToast();
  const {
    path = "trip/packing-list.md",
    t0,
    run = "1",
  } = useLocalSearchParams<{ path?: string; t0?: string; run?: string }>();
  const page = samplePages[path];
  const name = path.split("/").pop() ?? path;
  // "page-lossy-consented" shows the page as it is after Edit anyway is confirmed (design review only).
  const [consented, setConsented] = useState(demoMode === "page-lossy-consented");
  // In this sample, Try again succeeds: the page opens as it would once the server answers.
  const [retried, setRetried] = useState(false);
  // The web view lost its page (loading failed or its process ended). Try again mounts a fresh one.
  // How the page was lost, if it was: "noSpace" when the editor files couldn't be written for lack of space.
  const [lostPage, setLostPage] = useState<false | "failed" | "noSpace">(false);
  const [attempt, setAttempt] = useState(0);
  const [uri, setUri] = useState<string | null>(null);
  // Design review only: a page file that isn't there, so the real load fails and the page shows its failure.
  // The editor files couldn't be written (a full disk, say): the page shows the could-not-open strip, and Try again
  // prepares them again.
  useEffect(() => {
    let current = true;
    // Design review only: the first preparation fails, as a full disk would make it.
    // Design review only: the first preparation fails, as a failed write would; "page-no-space" fails it with the
    // system's out-of-space message.
    const prepare =
      attempt === 0 && demoMode === "page-cache-fails"
        ? Promise.reject(new Error("demo"))
        : attempt === 0 && demoMode === "page-no-space"
          ? Promise.reject(new Error("No space left on device"))
          : editorHtmlUri();
    prepare.then(
      (found) => {
        // Design review only: the first open finds the page's font files gone, so its fonts can't load.
        if (attempt === 0 && demoMode === "page-fonts-missing")
          for (const font of editorFontFiles) {
            try {
              font.delete();
            } catch {
              /* already gone */
            }
          }
        if (current)
          setUri(
            demoMode === "page-load-fails" ? found.replace(/page\.html$/, "missing.html") : found,
          );
      },
      (error) => {
        if (current) setLostPage(isOutOfSpace(error) ? "noSpace" : "failed");
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);
  const [explaining, setExplaining] = useState(demoMode === "page-deleted-explain");
  useBackCloses(explaining, () => setExplaining(false));
  const startedAt = useMemo(() => Number(t0) || Date.now(), [t0]);
  // Loading lines cover the page until it reports its first paint, so a slow start is never a blank page.
  const [painted, setPainted] = useState(false);
  // Design review only: once the page paints, the editor files go, as when iOS clears the cache while the app runs,
  // and the page loads again without them. Try again must then open it.
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (demoMode !== "page-cache-cleared" || !painted || reload > 0 || attempt > 0) return;
    try {
      new Directory(editorFolderUri).delete();
    } catch {
      /* already gone */
    }
    setPainted(false);
    setReload(1);
  }, [painted]);
  // When the screen first rendered, to tell React Native's share of the time from the web view's.
  const mountAt = useRef(Date.now());
  // When the page's Inter faces had loaded, just before it drew: the part of the first text that waits for the font.
  const fontsAt = useRef<number | null>(null);
  const focused = useIsFocused();

  const markKey: MarkKey | null = demo.deleted
    ? "deleted"
    : demo.offline
      ? "readOnlyOffline"
      : demo.opening
        ? "opening"
        : page?.large
          ? "tooLarge"
          : null;
  const lossy = page?.lossy === true && !consented;
  // A live note is always editable, as on the desktop, unless something holds it read-only.
  const couldNotOpen = demo.couldNotOpen && !retried;
  const editable = page !== undefined && !page.large && !lossy && markKey === null && !couldNotOpen;
  const web = useRef<ComponentRef<typeof WebView>>(null);
  useEffect(() => {
    web.current?.injectJavaScript(`window.__dohcSetEditable?.(${editable}); true;`);
  }, [editable]);
  // "Done" is the system's word for closing the keyboard (a platform difference): it shows only while typing.
  const typing = useKeyboardState((state) => state.isVisible);
  // WKWebView's own keyboard handling is off (it moved the page on every tap), so the page hears how much the
  // keyboard covers and keeps the caret above it.
  const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  useEffect(() => {
    if (!painted) return;
    web.current?.injectJavaScript(`window.__dohcKeyboard?.(${keyboardHeight}); true;`);
  }, [keyboardHeight, painted]);
  const endEditing = () => {
    web.current?.injectJavaScript("window.__dohcEndEditing?.(); true;");
    if (Platform.OS === "android") void KeyboardController.dismiss();
  };
  // A large file has no editor, and a page that didn't load has no web view: both copy/export the text as it was read.
  const wantsMarkdown = useRef<((text: string) => void) | null>(null);
  const exportCleanup = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportCleanup.current?.();
      exportCleanup.current = null;
    };
  }, []);
  const [copied, markCopied] = useCopiedMark();
  const withMarkdown = (run: (text: string) => void) => {
    if (!page) return;
    if (page.large || !web.current) {
      run(page.markdown);
      return;
    }
    wantsMarkdown.current = run;
    web.current.injectJavaScript(
      `(window.__dohcCopyMarkdown ?? (() => window.ReactNativeWebView?.postMessage('{"kind":"markdownUnavailable"}')))(); true;`,
    );
  };
  const copyMarkdown = () =>
    withMarkdown((text) => {
      copyText(text);
      markCopied();
    });
  const exportMarkdown = () =>
    withMarkdown((text) => {
      void exportMarkdownFile(name, text).then((result) => {
        if (!mountedRef.current) {
          result.remove();
          return;
        }
        if (result.ok) {
          exportCleanup.current?.();
          exportCleanup.current = result.remove;
        } else {
          showToast({ tone: "failure", title: workspaceWords.fileOpenFailed });
        }
      });
    });
  // A page whose view couldn't load shows nothing to read, so it takes the page-level failure, as Couldn't read does.
  // A path with no page stays missing whatever Try again does; Try again clears only a demo's failure.
  const failure: Failure | null = lostPage
    ? "couldntOpen"
    : page === undefined
      ? "noLongerAvailable"
      : retried
        ? null
        : demo.failure;

  const editAnyway = async () => {
    const sure = await confirm({
      title: documentWords.editAnywayTitle,
      message: editAnywayMessage(page?.history ?? null),
      confirm: documentWords.editAnyway,
      destructive: true,
    });
    if (sure) setConsented(true);
  };

  const handlers: PageHandlers = {
    retry: () => {
      // The web view waits for the editor files to be prepared again, so it never loads a file that's gone.
      if (lostPage) {
        setLostPage(false);
        setPainted(false);
        setUri(null);
        setAttempt((value) => value + 1);
      } else setRetried(true);
    },
    editAnyway: () => void editAnyway(),
  };

  // Design review only: open the Edit anyway sheet without a tap.
  useEffect(() => {
    if (demoMode !== "page-lossy-sheet") return;
    const timer = setTimeout(() => void editAnyway(), 900);
    return () => clearTimeout(timer);
  }, []);

  // Time from the tap to the first text on screen, kept for launch measurements.
  const handleMessage = (raw: string) => {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof data !== "object" || data === null || !("kind" in data)) return;
    // The typing report has no time stamp of its own, so it's handled before the timed messages.
    if (data.kind === "typing") {
      void new File(Paths.document, "page-typing.json").write(JSON.stringify({ path, ...data }));
      return;
    }
    // The editor's answer to Copy or Export as Markdown: the page with the person's edits.
    if (data.kind === "markdown" || data.kind === "markdownUnavailable") {
      const done = wantsMarkdown.current;
      wantsMarkdown.current = null;
      const text =
        data.kind === "markdown" && "markdown" in data && typeof data.markdown === "string"
          ? data.markdown
          : page?.markdown;
      if (text !== undefined) done?.(text);
      return;
    }
    if (!("at" in data) || typeof data.at !== "number") return;
    if (data.kind === "fonts") {
      fontsAt.current = data.at;
      return;
    }
    // The page's fonts didn't load, so it didn't draw: the could-not-open strip, and Try again mounts a fresh page.
    if (data.kind === "fontsFailed") {
      setLostPage("failed");
      return;
    }
    if (data.kind === "painted") {
      setPainted(true);
      // A file the simulator script reads, as the editor test does; nothing shows on screen.
      void new File(Paths.document, `page-first-text-${run}.json`).write(
        JSON.stringify({
          path,
          run: Number(run),
          t0: startedAt,
          ms: Math.round(data.at - startedAt),
          mountMs: Math.round(mountAt.current - startedAt),
          fontsMs: fontsAt.current === null ? null : Math.round(fontsAt.current - startedAt),
          // In the web view: reading the Markdown, drawing the body, and the frame that shows it.
          phases: "phases" in data ? data.phases : null,
        }),
      );
      // Design review only: "page-warm" opens the page again three times in the same run, for warm timings.
      if (demoMode === "page-warm" && Number(run) < 4) {
        setTimeout(
          () =>
            router.replace({
              pathname: "/page",
              params: { path, t0: String(Date.now()), run: String(Number(run) + 1) },
            }),
          800,
        );
      }
    }
  };

  // The page and its settings, injected before the page script runs.
  const pageJson = page
    ? JSON.stringify({
        title: page.title,
        icon: page.icon,
        properties: page.properties,
        markdown: page.markdown,
        large: page.large === true,
        editable,
        textScale: PixelRatio.getFontScale(),
        autotype: demoMode === "page-type",
      })
    : "null";
  const injected = page ? `window.__dohcPage = ${pageJson}; true;` : undefined;

  // The header reads the latest render's handlers, so it is sent again only when what it shows changes.
  const headerActions = useLatest({ endEditing, copyMarkdown, exportMarkdown });
  const options = useMemo(
    () => ({
      title: name,
      headerLargeTitle: false,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
      // With a mark, the whole title block is the tap target, as iOS treats a tappable title.
      headerTitle: () =>
        markKey ? (
          <Pressable
            onPress={() => setExplaining((value) => !value)}
            android_ripple={ripple(theme)}
            style={({ pressed }) => [styles.headerTitle, styles.titleTarget, pressOpacity(pressed)]}
            accessibilityRole="button"
            accessibilityLabel={`${name}, ${labelOf(markKey)}`}
            accessibilityValue={{ text: explanationOf(markKey) }}
          >
            <Text style={[styles.name, { color: theme.ink }]} numberOfLines={1}>
              {name}
            </Text>
            <Mark markKey={markKey} theme={theme} />
          </Pressable>
        ) : (
          <Text
            style={[styles.name, { color: theme.ink }]}
            numberOfLines={1}
            accessibilityRole="header"
          >
            {name}
          </Text>
        ),
      headerRight:
        Platform.OS === "android"
          ? () =>
              typing ? (
                <HeaderButton label="Done" onPress={() => headerActions.current.endEditing()} />
              ) : (
                <HeaderButton
                  icon={copied ? Check : EllipsisVertical}
                  label={documentWords.documentActions}
                  onPress={() =>
                    void documentActions({
                      copyMarkdown: () => headerActions.current.copyMarkdown(),
                      exportMarkdown: () => headerActions.current.exportMarkdown(),
                    })
                  }
                />
              )
          : undefined,
    }),
    [name, theme, markKey, typing, copied, headerActions],
  );
  return (
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      {/* The file's name, and under it the mark when there is one, as a conversation's name sits over its members. */}
      <Stack.Screen options={options} />
      {Platform.OS === "ios" ? (
        <Stack.Toolbar placement="right">
          {typing ? (
            <Stack.Toolbar.Button variant="done" onPress={endEditing}>
              Done
            </Stack.Toolbar.Button>
          ) : null}
          <Stack.Toolbar.Button
            hidden={typing}
            icon="bubble.left"
            accessibilityLabel={documentWords.openChat(name)}
            onPress={() => router.back()}
          />
          <Stack.Toolbar.Menu
            hidden={typing}
            icon={copied ? "checkmark" : "ellipsis"}
            accessibilityLabel={documentWords.documentActions}
          >
            <Stack.Toolbar.MenuAction icon="doc.on.doc" onPress={copyMarkdown}>
              {documentWords.copyAsMarkdown}
            </Stack.Toolbar.MenuAction>
            <Stack.Toolbar.MenuAction icon="square.and.arrow.up" onPress={exportMarkdown}>
              {documentWords.exportMarkdown}
            </Stack.Toolbar.MenuAction>
          </Stack.Toolbar.Menu>
        </Stack.Toolbar>
      ) : null}
      {demo.offline ? <SyncBand problem="serverUnreachable" /> : null}
      {failure ? (
        // As the desktop's empty state: a failure draws the triangle in danger, a missing thing the dohc mark.
        <View style={styles.failure}>
          {failure !== "noLongerAvailable" ? (
            <TriangleAlert size={22} color={theme.danger} strokeWidth={1.9} />
          ) : (
            <DohcMark size={30} color={theme.line} />
          )}
          <Text style={[styles.failureText, { color: theme.muted }]}>{documentWords[failure]}</Text>
          {/* Try again helps only once space is freed, so the page says what to do first. */}
          {lostPage === "noSpace" ? (
            <Text style={[styles.failureText, { color: theme.muted }]}>
              {documentWords.notEnoughStorage}
            </Text>
          ) : null}
          {/* A file that's gone has nothing to try again: only a failure Try again can fix offers it. */}
          {failure === "noLongerAvailable" ? null : (
            <ActionPill
              label={pageFailureAction.label}
              onPress={handlers[pageFailureAction.name]}
            />
          )}
        </View>
      ) : page ? (
        <>
          {pageNotices({ couldNotOpen, lossy, large: page.large === true }).map((notice) => (
            <Strip
              key={notice.key}
              theme={theme}
              icon="lock"
              text={notice.text}
              action={notice.action?.label}
              onAction={notice.action ? handlers[notice.action.name] : undefined}
            />
          ))}
          {!uri ? null : (
            <PageScrollTop
              key={`${attempt}:${reload}`}
              active={focused}
              ready={painted}
              style={styles.web}
            >
              <WebView
                ref={web}
                originWhitelist={["file://*"]}
                source={{ uri }}
                // Read access to the editor's folder only: the page never reads the rest of the app's files.
                allowingReadAccessToURL={editorFolderUri}
                allowFileAccess
                injectedJavaScriptBeforeContentLoaded={injected}
                onMessage={(event) => handleMessage(event.nativeEvent.data)}
                onError={() => setLostPage("failed")}
                onContentProcessDidTerminate={() => setLostPage("failed")}
                onRenderProcessGone={() => setLostPage("failed")}
                keyboardDisplayRequiresUserAction={false}
                // WebKit's own bar above the keyboard repeats Done; the header's system Done is the one way out.
                hideKeyboardAccessoryView
                removeIosKeyboardObserver
                // The page scrolls inside its own container; the web view itself never scrolls.
                scrollEnabled={false}
                // The page scales its text by the system's size (`textScale`); Android's web view would scale it again.
                textZoom={100}
                style={[styles.web, { backgroundColor: theme.bg }]}
              />
            </PageScrollTop>
          )}
          {painted ? null : <PageLoading theme={theme} />}
        </>
      ) : null}
      {explaining && markKey ? (
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => setExplaining(false)}
          accessibilityElementsHidden
        >
          <View
            style={[
              styles.popover,
              { top: 4, backgroundColor: theme.raised, borderColor: theme.raisedLine },
            ]}
          >
            <Text style={[styles.popoverText, { color: theme.ink }]}>{explanationOf(markKey)}</Text>
          </View>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = pageStyles;
