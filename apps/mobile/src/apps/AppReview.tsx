import { appWords } from "@dohc/interface-words/apps";
import { documentWords } from "@dohc/interface-words/documents";
import { sharingWords } from "@dohc/interface-words/sharing";
import type { ServerProblemKind } from "@dohc/interface-words/account";
import { Stack, useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { ChevronRight, FileCode, ShieldAlert, ShieldCheck, ShieldQuestion } from "../icons";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAccountStores } from "../account/AccountProvider";
import { Button } from "../account/Button";
import { ProblemLine } from "../account/ProblemLine";
import { confirm } from "../confirm";
import { ActionPill } from "../notices/ActionPill";
import { requestGenerations, ServerError, shownProblem } from "../server/client";
import { appName, shortVersion, type AppReview, type AppSource } from "../server/phoneApps";
import { phoneWrites } from "../server/phoneWrites";
import { replacingReview } from "../home/homeModel";
import { useTheme } from "../theme";
import { pressFill, ripple, TOUCH } from "../touch";
import { HoldRow, ScreenFailure, useHeld } from "../workspace/ListStates";
import { haptics } from "../haptics";
import { useProblemText } from "../workspace/useView";
import type { AppRunner, WorkspaceApps } from "./appStore";
import { canOpenApps } from "./canOpenApps";
import { reviewControls, reviewStatus } from "./reviewControls";
import { RowPressable } from "../useRowPress";
import { Rotating } from "../Rotating";

// An app's review, from Home: when it was published, who published or made it, what it can reach, its version and
// declared source under Details, and Approve, Open and Revoke. A newer copy of the person's approved app says whether
// its permissions changed, by the server's exact comparison, and marks each Collection and operation it newly or
// differently reaches. Approve and Allow open the app too, where this build can.
// Revoke on the person's own app revokes every approved version of it (appStore.ts), and shows while any one stands. A
// Member app lists only what both its author and the person can do, and Allow and open allows exactly that. Approve,
// Allow and Open need phone writes (canOpenApps.ts). Revoke shows on every phone, as an account-wide approval's way
// back. Answers land only while their request is the latest and their sign-in and workspace are still open. Errors
// show in place, as on any screen outside the tabs.

let publishedOffset = Number.NaN;
let publishedDate: Intl.DateTimeFormat;
const publishedOn = (ms: number) => {
  const offset = new Date().getTimezoneOffset();
  if (offset !== publishedOffset) {
    publishedOffset = offset;
    publishedDate = new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  }
  return publishedDate.format(ms);
};
export function AppReviewScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { apps, runner } = useAccountStores();
  if (!apps || !id) return <ScreenFailure text={appWords.reviewFailed} />;
  return (
    <Review key={`${apps.workspaceId}:${id}`} apps={apps} runner={runner} publicationId={id} />
  );
}

type Loaded<T> = {
  readonly value: T | null;
  readonly problem: ServerProblemKind | null;
  readonly fresh: boolean;
};

/** Reads whose answers replace each other, landing only while `apps` is live. */
function useLatest<T>(
  apps: WorkspaceApps,
  read: () => Promise<T>,
  initial: T | null = null,
  clearOnDenied = false,
) {
  const [state, setState] = useState<Loaded<T>>(() => ({
    value: initial,
    problem: null,
    fresh: false,
  }));
  const reads = useRef(requestGenerations());
  const loading = useRef(false);
  const [reading, setReading] = useState(false);
  const load = useCallback(() => {
    const request = reads.current.next();
    loading.current = true;
    setReading(true);
    const lands = () => {
      if (reads.current.isLatest(request)) setReading(false);
      return apps.isLive() && reads.current.isLatest(request);
    };
    read().then(
      (value) => {
        if (!lands()) return;
        loading.current = false;
        setState({ value, problem: null, fresh: true });
      },
      (error: unknown) => {
        const problem = shownProblem(error);
        if (!lands()) return;
        loading.current = false;
        if (problem === null) return;
        const drop = clearOnDenied && problem === "refused";
        setState((previous) => ({
          value: drop ? null : previous.value,
          problem,
          fresh: drop ? false : previous.fresh,
        }));
      },
    );
  }, [apps, read, clearOnDenied]);
  const invalidate = useCallback(() => {
    setState((previous) => (previous.fresh ? { ...previous, fresh: false } : previous));
  }, []);
  return { state, load, loading, reading, invalidate };
}

function Review({
  apps,
  runner,
  publicationId,
}: {
  apps: WorkspaceApps;
  runner: AppRunner;
  publicationId: string;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const problemText = useProblemText();
  const read = useCallback(() => apps.readReview(publicationId), [apps, publicationId]);
  const [initial] = useState(() => apps.cachedReview(publicationId));
  const { state, load, reading, invalidate } = useLatest(apps, read, initial, true);
  useEffect(load, [load]);
  // Leaving the review ends a launch still on its way, and its move to the runner.
  const [leaving] = useState(() => new AbortController());
  useEffect(() => () => leaving.abort(), [leaving]);
  const [running, setRunning] = useState<"approve" | "open" | "revoke" | null>(null);
  const busy = running !== null;
  const [failure, setFailure] = useState<{ text: string; retry(): void } | null>(null);
  const catalog = useSyncExternalStore(apps.subscribe, apps.state);
  const listed = catalog.apps?.find((app) => app.publicationId === publicationId);
  const review = state.value;
  const params = useLocalSearchParams<{ root?: string; restorable?: string }>();
  const shown = useRef(
    review ??
      listed ??
      (params.root ? { publicationId, appRoot: params.root, audience: "owner" as const } : null),
  );
  shown.current = review ?? listed ?? shown.current;
  const [readsAtOpen] = useState(() => apps.state().serverReads);
  const focused = useIsFocused();
  const gone =
    focused &&
    catalog.serverReads > readsAtOpen &&
    !listed &&
    !(review ? review.restorable : params.restorable === "1");
  const stale =
    !gone && focused && !busy && state.fresh && !!review && !apps.cachedReview(publicationId);
  useEffect(() => {
    if (!stale) return;
    invalidate();
    load();
  }, [stale, invalidate, load]);
  useEffect(() => {
    if (!gone) return;
    const app = shown.current;
    const id = app ? replacingReview(catalog.apps ?? [], app) : null;
    if (app && id)
      router.replace({
        pathname: "/app-review",
        params: { id, root: encodeURIComponent(app.appRoot) },
      });
    else if (router.canGoBack()) router.back();
  }, [gone]);
  const waiting = busy || !state.fresh;
  const name = review ? appName(review) : listed ? appName(listed) : "";

  // One action at a time. Its failure's Try again repeats it; a changed app's reads the review again.
  const here = () => !leaving.signal.aborted && apps.isLive();
  const act = async (
    kind: "approve" | "open" | "revoke",
    failed: string | (() => string),
    run: (app: AppReview) => Promise<unknown>,
    mutates = true,
  ) => {
    if (busy || !state.fresh || !review) return;
    setRunning(kind);
    setFailure(null);
    try {
      await run(review);
    } catch (error) {
      const problem = shownProblem(error);
      if (here() && problem !== null)
        setFailure(
          error instanceof ServerError && error.code === "conflict"
            ? {
                text: appWords.changed,
                retry: () => {
                  setFailure(null);
                  load();
                },
              }
            : {
                text: `${typeof failed === "string" ? failed : failed()} ${problemText(problem)}`,
                retry: () => void actRef.current(kind, failed, run, mutates),
              },
        );
    } finally {
      if (here()) {
        setRunning(null);
        if (mutates) invalidate();
        load();
      }
    }
  };
  const actRef = useRef(act);
  actRef.current = act;
  const launch = (app: AppReview) => {
    const opening = apps.open({ ...app, name }, leaving.signal);
    if (!leaving.signal.aborted && apps.isLive()) router.push("/app-run");
    return opening;
  };
  const approve = () => {
    let approved = false;
    let failed: string = appWords.approveFailed;
    return act(
      "approve",
      () => failed,
      async (app) => {
        if (!approved) {
          failed = app.restorable
            ? appWords.restoreFailed
            : app.member
              ? appWords.allowFailed
              : appWords.approveFailed;
          await apps.approve(app);
          approved = true;
          if (here()) haptics.landed();
        }
        failed = appWords.openFailed;
        if (!canOpenApps) return;
        setRunning("open");
        await launch(app);
      },
    );
  };
  const open = () => act("open", appWords.openFailed, launch, false);
  // This app's web process died while it ran: the runner's screen has left, and Try again opens it again. The runner
  // forgets it when its sign-in or workspace ends.
  const stopped = useSyncExternalStore(runner.subscribe, runner.stopped);
  const stoppedHere =
    stopped?.publicationId === publicationId && stopped.workspaceId === apps.workspaceId;
  const revoke = async () => {
    if (
      await confirm({
        title: appWords.revokeTitle(name),
        message: review?.member ? appWords.memberRevokeBody : appWords.revokeBody,
        confirm: appWords.revoke,
        destructive: true,
      })
    )
      void act("revoke", appWords.revokeFailed, (app) => apps.revoke(app));
  };

  const loadingOptions = useMemo(() => ({ title: name }), [name]);
  const options = useMemo(
    () => ({
      title: name,
      headerTransparent: false,
      headerStyle: { backgroundColor: theme.bg },
      headerShadowVisible: false,
    }),
    [name, theme],
  );
  if (!review)
    return state.problem ? (
      <ScreenFailure
        text={appWords.reviewFailed}
        cause={problemText(state.problem)}
        onRetry={load}
      />
    ) : (
      <>
        {name ? <Stack.Screen options={loadingOptions} /> : null}
        <HoldRow />
      </>
    );
  const { member } = review;
  const change = review.approved || member ? null : review.capabilityChange;
  const status = !change
    ? {
        Mark: review.approved ? ShieldCheck : ShieldQuestion,
        color: review.approved ? theme.accent : theme.muted,
        text: reviewStatus(review, phoneWrites),
      }
    : change.unchanged
      ? { Mark: ShieldCheck, color: theme.success, text: appWords.permissionsUnchanged }
      : { Mark: ShieldAlert, color: theme.warning, text: appWords.permissionsChanged };
  const mark = (datasetId: string, operation?: string) => {
    if (!change) return null;
    const added = change.addedDatasetIds.includes(datasetId);
    if (operation)
      return !added && change.addedOperationNames[datasetId]?.includes(operation)
        ? appWords.newMark
        : null;
    if (added) return appWords.newMark;
    return change.changedDatasetIds.includes(datasetId) ? appWords.changedMark : null;
  };
  const tag = (text: string | null) =>
    text ? <Text style={[styles.mark, { color: theme.warning }]}> {text}</Text> : null;
  const controls = reviewControls(review, { phoneWrites, canOpen: canOpenApps });
  const revocable =
    !review.restorable && (controls.revoke || apps.copiesToRevoke(review).length > 1);
  const working =
    running === "open"
      ? documentWords.opening
      : running === "approve"
        ? (controls.approving ?? undefined)
        : undefined;
  const checking =
    !busy && !state.fresh && reading && (controls.open || !!controls.approve || revocable);
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.bg }}
      contentContainerStyle={[styles.content, { paddingBottom: 48 + insets.bottom }]}
    >
      <Stack.Screen options={options} />
      {state.problem ? (
        <ProblemLine
          text={`${appWords.reviewFailed} ${problemText(state.problem)}`}
          onRetry={load}
        />
      ) : null}
      <View style={styles.status}>
        <status.Mark size={20} color={status.color} strokeWidth={1.9} />
        <Text style={[styles.body, { color: theme.ink }]}>{status.text}</Text>
      </View>
      {change ? (
        <Text style={[styles.note, { color: theme.muted }]}>
          {review.restorable
            ? appWords[change.unchanged ? "restoreSameReach" : "restoreChangedReach"]
            : appWords[change.unchanged ? "sameReach" : "changedReach"]}
        </Text>
      ) : null}
      {review.restorable && !review.approved ? (
        <Text style={[styles.note, { color: theme.muted }]}>{appWords.restoreNote}</Text>
      ) : null}
      {member ? (
        <Text style={[styles.note, { color: theme.muted }]}>
          {member.author ? appWords.sharedBy(member.author) : appWords.sharedByMember}
        </Text>
      ) : null}
      <Text style={[styles.note, { color: theme.muted }]}>
        {appWords.published(publishedOn(review.createdAtMs))}
      </Text>
      {review.agent ? (
        <Text style={[styles.note, { color: theme.muted }]}>
          {review.agent.label
            ? appWords.publishedBy(review.agent.label)
            : appWords.publishedByAgent}
        </Text>
      ) : null}
      {canOpenApps ? null : (
        <Text style={[styles.note, { color: theme.muted }]}>{appWords.cantOpenHere}</Text>
      )}
      {controls.open ? (
        <Button label={appWords.open} onPress={open} disabled={waiting} busy={working} />
      ) : null}
      {controls.approve ? (
        <Button label={controls.approve} onPress={approve} disabled={waiting} busy={working} />
      ) : null}
      {revocable ? (
        <View style={styles.row}>
          <ActionPill
            label={running === "revoke" ? appWords.revoking : appWords.revoke}
            onPress={revoke}
            busy={running === "revoke"}
            disabled={!state.fresh || busy}
          />
        </View>
      ) : null}
      {checking ? <CheckingLine /> : null}
      {failure ? (
        <ProblemLine text={failure.text} onRetry={failure.retry} />
      ) : stoppedHere ? (
        <ProblemLine text={appWords.stopped} onRetry={open} />
      ) : null}

      <Text style={[styles.heading, { color: theme.ink }]} accessibilityRole="header">
        {appWords.reach}
      </Text>
      {member ? (
        <Text style={[styles.note, { color: theme.muted }]}>{appWords.memberNote}</Text>
      ) : null}
      {review.reach.length === 0 ? (
        <Text style={[styles.body, { color: theme.ink }]}>{appWords.reachesNothing}</Text>
      ) : null}
      {review.reach.map((collection) => (
        <View key={collection.datasetId} style={styles.group}>
          <Text style={[styles.body, styles.strong, { color: theme.ink }]}>
            {collection.name}
            {collection.alias ? (
              <Text style={[styles.alias, { color: theme.muted }]}> {collection.alias}</Text>
            ) : null}
            {tag(mark(collection.datasetId))}
          </Text>
          {collection.access ? (
            <Text style={[styles.note, { color: theme.muted }]}>
              {appWords.access(sharingWords.level[collection.access])}
            </Text>
          ) : null}
          {collection.operations.map((operation) => (
            <View key={operation.name} accessible>
              <Text style={[styles.body, { color: theme.ink }]}>
                {operation.name}
                {tag(mark(collection.datasetId, operation.name))}
              </Text>
              <Text style={[styles.note, { color: theme.muted }]}>
                {operation.readOnly ? appWords.readsRecords : appWords.changesRecords}
              </Text>
              {operation.fields.length > 0 ? (
                <Text style={[styles.note, { color: theme.muted }]}>
                  {appWords.fields(operation.fields.join(", "))}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ))}
      <Text style={[styles.note, { color: theme.muted }]}>{appWords.sendsElsewhere}</Text>

      {!review.restorable && !member && phoneWrites && review.previousVersions.length > 0 ? (
        <>
          <Text style={[styles.heading, { color: theme.ink }]} accessibilityRole="header">
            {appWords.earlierVersions}
          </Text>
          {review.previousVersions.map((prev) => {
            const approved = appWords.approvedOn(publishedOn(prev.approvedAtMs));
            const rev = appWords.sourceRevision(shortVersion(prev));
            const params = {
              id: prev.publicationId,
              root: encodeURIComponent(review.appRoot),
              restorable: "1",
            };
            return (
              <RowPressable
                key={prev.publicationId}
                onPressIn={() => apps.prefetchReview(prev.publicationId)}
                onPress={() => router.push({ pathname: "/app-review", params })}
                android_ripple={ripple(theme)}
                style={({ pressed }) => [styles.previousRow, pressFill(theme, pressed)]}
                accessibilityRole="button"
                accessibilityLabel={`${approved}, ${rev}`}
              >
                <View style={styles.previousText}>
                  <Text style={[styles.body, { color: theme.ink }]}>{approved}</Text>
                  <Text style={[styles.note, { color: theme.muted }]}>{rev}</Text>
                </View>
                <ChevronRight size={16} color={theme.muted} strokeWidth={2} />
              </RowPressable>
            );
          })}
        </>
      ) : null}

      <Text style={[styles.heading, { color: theme.ink }]} accessibilityRole="header">
        {appWords.details}
      </Text>
      <Text style={[styles.note, { color: theme.muted }]}>
        {appWords.sourceRevision(shortVersion(review))}
      </Text>
      <Text style={[styles.note, { color: theme.muted }]}>{appWords.sourceNote}</Text>
      {review.sources.map((path) => (
        <SourceFile key={path} apps={apps} publicationId={publicationId} path={path} />
      ))}
    </ScrollView>
  );
}

function CheckingLine() {
  const theme = useTheme();
  return useHeld() ? (
    <Text style={[styles.note, { color: theme.muted }]} accessibilityLiveRegion="polite">
      {appWords.checkingForChanges}
    </Text>
  ) : null;
}

/** One declared source file, read as plain text when opened. Never run, and never shown in a web view. */
function SourceFile(props: { apps: WorkspaceApps; publicationId: string; path: string }) {
  const { apps, publicationId, path } = props;
  const theme = useTheme();
  const problemText = useProblemText();
  const [open, setOpen] = useState(false);
  const read = useCallback(
    () => apps.operations.source(publicationId, path),
    [apps, publicationId, path],
  );
  const { state, load, loading } = useLatest<AppSource>(apps, read);
  const prefetch = () => {
    if (!open && !state.value && !loading.current) load();
  };
  const toggle = () => {
    prefetch();
    setOpen(!open);
  };
  return (
    <View>
      <RowPressable
        onPressIn={prefetch}
        onPress={toggle}
        android_ripple={ripple(theme)}
        style={({ pressed }) => [styles.file, pressFill(theme, pressed)]}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={path}
      >
        <FileCode size={18} color={theme.ink} strokeWidth={1.9} />
        <Text style={[styles.path, { color: theme.ink }]} numberOfLines={2}>
          {path}
        </Text>
        <Rotating degrees={open ? 90 : 0}>
          <ChevronRight size={16} color={theme.muted} strokeWidth={2} />
        </Rotating>
      </RowPressable>
      {!open ? null : state.value?.available ? (
        <ScrollView horizontal style={[styles.code, { backgroundColor: theme.panel2 }]}>
          <Text selectable style={[styles.mono, { color: theme.ink }]}>
            {state.value.text}
          </Text>
        </ScrollView>
      ) : state.value ? (
        <Text style={[styles.note, { color: theme.muted }]}>{appWords.sourceUnavailable}</Text>
      ) : state.problem ? (
        <ProblemLine
          text={`${appWords.sourceFailed} ${problemText(state.problem)}`}
          onRetry={load}
        />
      ) : (
        <HoldRow />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { gap: 12, padding: 16, paddingBottom: 120 },
  status: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 },
  row: { flexDirection: "row" },
  heading: { fontSize: 20, fontWeight: "600", marginTop: 16 },
  group: { gap: 6 },
  body: { flexShrink: 1, fontSize: 17, lineHeight: 22 },
  strong: { fontWeight: "600" },
  mark: { fontSize: 15, fontWeight: "400" },
  note: { fontSize: 15, lineHeight: 20 },
  file: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: TOUCH },
  previousRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 48,
    paddingVertical: 6,
  },
  previousText: { flex: 1, gap: 2 },
  path: { flex: 1, fontSize: 17 },
  code: { borderRadius: 8, padding: 12 },
  alias: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 13 },
  mono: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 13,
    lineHeight: 18,
  },
});
