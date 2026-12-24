import { createContext, memo, useContext, useEffect, useSyncExternalStore } from "react";
import type { Placement } from "../../canvasPlacement";
import type { AgentLights } from "./agentLights";
import { lightOf, pageKey } from "./agentWatch";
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
