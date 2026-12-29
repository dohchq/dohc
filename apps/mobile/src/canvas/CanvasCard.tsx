import { memo, type ComponentProps } from "react";
import { LandsOnCapture, type CaptureLanding } from "../home/captureLanding";
import { Settles } from "../Landed";
import { sameFields } from "../sameFields";
import { Widget } from "./Widget";

type Props = Pick<ComponentProps<typeof Widget>, "source" | "sticky" | "change"> & {
  id: string;
  /** Its share of the row's width. */
  flex: number;
  inset: number;
  /** For the card of this workspace's Incoming, which settles as a capture lands. */
  landing: CaptureLanding | null;
  /** Read at the tap, so a card that wasn't drawn again still does what the screen does now. */
  actions: { readonly current: { open(id: string): void; showChange(id: string): void } };
};

const same = (a: unknown, b: unknown) =>
  Object.is(a, b) ||
  (typeof a === "object" && typeof b === "object" && a && b ? sameFields(a, b) : false);

/**
 * One card on the overview, drawn again only when something it was given changes. A source or change can be a new object
 * that says the same, so each is compared by its fields. The Room card follows its agents, and is not one of these.
 */
export const CanvasCard = memo(
  function CanvasCard({ id, source, sticky, change, flex, inset, landing, actions }: Props) {
    const widget = (
      <Widget
        source={source}
        sticky={sticky}
        change={change}
        onShowChange={() => actions.current.showChange(id)}
        onPress={() => actions.current.open(id)}
      />
    );
    return (
      <Settles landed={change?.landed ?? false} style={{ flex, marginTop: inset }}>
        {landing ? <LandsOnCapture landing={landing}>{widget}</LandsOnCapture> : widget}
      </Settles>
    );
  },
  // Every prop, so a new one can't be left out.
  (before, after) =>
    (Object.keys(after) as (keyof Props)[]).every((key) => same(before[key], after[key])),
);
