import { appWords } from "@dohc/interface-words/apps";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ServerError, shownProblem } from "../server/client";
import { currentApp } from "../home/homeModel";
import type { PhoneApp } from "../server/phoneApps";
import { useFailureReport, useProblemText } from "../workspace/useView";
import type { AppRunner, AppScope, WorkspaceApps } from "./appStore";
import { canOpenApps } from "./canOpenApps";
import { opensFromHome } from "./reviewControls";

/**
 * Home's tap on an app: an approved one opens, one launch at a time, and any other opens its review. Leaving Home ends
 * a launch still on its way. A failed launch, or the app Home opened stopping, is a toast and a Notices row, one per
 * app. Try again acts on the app's current row: it opens the app while it is approved, its review otherwise. Once the
 * owner's app is replaced, it acts on the row Home shows for its folder; once the catalog no longer lists it, nothing. A
 * refused launch reads the apps again first.
 */
export function useOpenApp(apps: WorkspaceApps | null, runner: AppRunner) {
  const router = useRouter();
  const { report, clear } = useFailureReport();
  const problemText = useProblemText();
  const reported = useRef(new Set<string>());
  const idOf = (publicationId: string) => `open:${apps?.workspaceId}:${publicationId}`;
  const [leaving] = useState(() => new AbortController());
  useEffect(() => () => leaving.abort(), [leaving]);
  useEffect(
    () => () => {
      for (const id of reported.current) clear(id);
    },
    [clear],
  );
  const busy = useRef(false);
  const opened = useRef<{
    readonly app: AppScope | null;
    readonly source: PhoneApp;
    readonly name: string;
  } | null>(null);
  const review = (app: PhoneApp) =>
    router.push({
      pathname: "/app-review",
      params: {
        id: app.publicationId,
        ...(app.audience === "owner" ? { root: encodeURIComponent(app.appRoot) } : {}),
      },
    });
  const fail = (failed: PhoneApp, name: string, title: string, body?: string) => {
    const id = idOf(failed.publicationId);
    reported.current.add(id);
    report(id, title, body, () => {
      clear(id);
      const now = currentApp(apps?.state().apps ?? [], failed);
      if (!now) return;
      if (opensFromHome(now, canOpenApps)) void latest.current.open(now, name);
      else review(now);
    });
  };

  const open = async (app: PhoneApp, name: string) => {
    if (!opensFromHome(app, canOpenApps)) return review(app);
    if (!apps || busy.current || leaving.signal.aborted || runner.launching()) return;
    busy.current = true;
    clear(idOf(app.publicationId));
    const here = () => !leaving.signal.aborted && apps.isLive();
    try {
      const opening = apps.open({ ...app, name }, leaving.signal);
      if (here()) router.push("/app-run");
      if (await opening) opened.current = { app: runner.state(), source: app, name };
    } catch (error) {
      const problem = shownProblem(error);
      if (!here() || problem === null) return;
      if (problem === "refused") await apps.refresh().catch(() => undefined);
      if (!here()) return;
      if (error instanceof ServerError && error.code === "conflict")
        fail(app, name, appWords.changed);
      else fail(app, name, appWords.openFailed, problemText(problem));
    } finally {
      busy.current = false;
    }
  };
  const latest = useRef({ open, review });
  latest.current = { open, review };
  const [actions] = useState(() => ({
    open: (app: PhoneApp, name: string) => latest.current.open(app, name),
    review: (app: PhoneApp) => latest.current.review(app),
  }));

  const stopped = useSyncExternalStore(runner.subscribe, runner.stopped);
  useEffect(() => {
    const home = opened.current;
    if (!stopped || stopped !== home?.app) return;
    opened.current = null;
    if (!leaving.signal.aborted && apps?.isLive()) fail(home.source, home.name, appWords.stopped);
  }, [stopped]);

  return actions;
}
