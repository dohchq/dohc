import { useNavigation, useRouter } from "expo-router";
import { useCallback, useRef } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { collectionRoute } from "../collections/collectionRoute";
import { currentApp } from "../home/homeModel";
import type { OnShown } from "./Arrival";
import { bootstrapSays, collectionRequest, type LoadRequest } from "./appNavigation";
import type { RunningApp } from "./appStore";

// A session that ended sooner than this after it opened isn't opened again, so a launch that fails at once can't loop.
const REOPEN_AFTER_MS = 60_000;

/**
 * What the running app's bootstrap asks of the phone, by a top load the web view refuses (appNavigation.ts):
 * - a table, or one of its records, shown above the app, as the desktop shows it beside the app. The app keeps running
 *   under it, and Back returns to it. Only a Collection the app's review says it reaches opens, one at a time, and only
 *   while the app is on top.
 * - its session ended with the app still there: the app opens again while it's still the running app and approved, as
 *   a tap on Open would. Each launch keeps its own time and the server's checks.
 * - its app is on screen, which `onShown` hears.
 */
export function useAppRequests(app: RunningApp, leaving: AbortSignal, onShown: OnShown) {
  const router = useRouter();
  const navigation = useNavigation();
  const { apps, collections, runner } = useAccountStores();
  const busy = useRef<"opening" | "ended" | null>(null);
  return useCallback(
    async (request: LoadRequest) => {
      const current = () => !leaving.aborted && runner.state()?.key === app.key;
      if (bootstrapSays("/shown", request, app.action))
        return current() ? onShown(navigation.isFocused()) : undefined;
      const here = () => busy.current !== "ended" && current() && navigation.isFocused();
      const asked = collectionRequest(request, app.action);
      const ended = !asked && bootstrapSays("/ended", request, app.action);
      // The bootstrap reports expiry only once, even while a Collection read is pending.
      if (
        !apps ||
        !(asked ? !busy.current && here() : ended && current() && busy.current !== "ended")
      )
        return;
      busy.current = ended ? "ended" : "opening";
      try {
        if (ended) {
          await apps.check().catch(() => undefined);
          if (!current()) return;
          const catalog = apps.state().apps ?? [];
          const listed = app.appRoot
            ? currentApp(catalog, {
                publicationId: app.publicationId,
                appRoot: app.appRoot,
                audience: "owner",
              })
            : catalog.find((each) => each.publicationId === app.publicationId);
          // Otherwise the app stops, and its review says so.
          if (listed?.approved && Date.now() - app.startedAtMs >= REOPEN_AFTER_MS) {
            try {
              const shown = await apps.open({ ...listed, name: app.name }, leaving);
              if (!shown && current()) runner.stop();
            } catch {
              if (current()) runner.stop();
            }
          } else runner.stop();
          return;
        }
        if (!asked || !collections) return;
        const review =
          apps.cachedReview(app.publicationId) ?? (await apps.readReview(app.publicationId));
        const reached = review.reach.find((each) => (each.alias ?? undefined) === asked.dataset);
        if (!reached || !here()) return;
        if (asked.record === undefined)
          router.push(collectionRoute(app.workspaceId, reached.datasetId, asked.table));
        else if (
          (await collections.openRecordAt(reached.datasetId, asked.table, asked.record, here)) &&
          here()
        )
          router.push("/collection-record");
      } catch {
        // Nothing opens; the app still runs, or its review says why it stopped.
      } finally {
        if (busy.current === "opening") busy.current = null;
      }
    },
    [app, apps, collections, runner, router, navigation, leaving, onShown],
  );
}
