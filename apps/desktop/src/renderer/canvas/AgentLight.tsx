import { createContext, memo, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import type { Placement } from "../../canvasPlacement";
import type { AgentLights } from "./agentLights";
import { lightOf, pageKey, showsSave } from "./agentWatch";
import { RUN_MS } from "./seen";
import { WidgetLight } from "./widgetLight";

/** Where a canvas's widgets find their lights. A canvas shared with someone has none. */
export const AgentLightsContext = createContext<{
  lights: AgentLights;
  canvasId: string;
  roomId: string;
} | null>(null);

const never = () => () => {};

/** The light on one card. Only this draws again when it changes, and not the card. */
export const AgentLight = memo(function AgentLight(props: {
  id: string;
  source: Placement["source"];
  privateThread: boolean | undefined;
  zoom: number;
}) {
  const at = useContext(AgentLightsContext);
  const light = useSyncExternalStore(at ? at.lights.subscribe : never, () =>
    at ? lightOf(at.lights, at, props) : null,
  );
  return light && <WidgetLight lit={light.lit} succeeded={light.succeeded} zoom={props.zoom} />;
});

/** Lights a web page for as long as an agent controls it. */
export function usePageLight(placementId: string, controlled: boolean): void {
  const at = useContext(AgentLightsContext);
  const lights = at?.lights;
  const key = at && pageKey(at.canvasId, placementId);
  useEffect(() => {
    if (!lights || !key || !controlled) return;
    lights.live(key, "control", true);
    return () => lights.live(key, "control", false);
  }, [lights, key, controlled]);
}

/**
 * Calls `play` as an agent's save to what this widget shows is confirmed. It says whether it could be
 * seen. In a run of saves only the first calls it, and once more when the run is over.
 */
export function useAgentSaves(
  source: Placement["source"],
  active: boolean,
  play: () => boolean,
): void {
  const lights = useContext(AgentLightsContext)?.lights;
  const now = useRef({ source, play });
  now.current = { source, play };
  useEffect(() => {
    if (!lights || !active) return;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let more = false;
    const stop = lights.onSaved((key, deleted) => {
      if (!showsSave(now.current.source, key, deleted)) return;
      if (quiet !== undefined) more = true;
      else if (!now.current.play()) return;
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        quiet = undefined;
        if (more) now.current.play();
        more = false;
      }, RUN_MS);
    });
    return () => {
      stop();
      clearTimeout(quiet);
    };
  }, [lights, active]);
}
