import { useEffect, useRef, useState } from "react";
import { bridge } from "./bridge";
import type { useShellError } from "./shell/useShellError";
import { SecondaryButton } from "./ui/controls";
import { Menu, MENU_EMPTY } from "./ui/Menu";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import type { WorkspaceSession } from "./workspace/workspaceSession";

type Shell = ReturnType<typeof useShellError>;
// One notice for all offers: what happened last replaces what it says.
const NOTICE = "offer-app";

/** Offers the canvas's owner an app this person built, as a proposal the owner reviews. */
export function OfferApp(props: {
  session: WorkspaceSession;
  workspaceId: string;
  owner: string;
  disabled: boolean;
  /** An offer was sent or taken back, so the proposals shown are out of date. */
  onChanged: () => void;
  showSuccess: Shell["showSuccessNotice"];
  reportError: Shell["reportShellError"];
}) {
  const { session, workspaceId, owner, onChanged, showSuccess, reportError } = props;
  const [open, setOpen] = useState(false);
  const [offering, setOffering] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Kept until an offer is confirmed, so trying again can't send the same app twice.
  const operationIds = useRef(new Map<string, string>());
  const found = useWorkspaceQuery(session, {
    key: JSON.stringify(["personal-apps", open]),
    manual: !open,
    load: async () => {
      const result = await bridge().publishOwnerApp({ action: "personalFolder", workspaceId });
      if (result.kind !== "personalFolder") throw new Error("dohc could not list your apps.");
      return result.apps;
    },
  });
  const takeBack = async (appRoot: string, proposalId: string) => {
    try {
      await bridge().withdrawShareChanges({ workspaceId, proposalId });
    } catch (error) {
      if (mounted.current)
        reportError(`dohc could not take back ${appRoot}.`, error, null, undefined, NOTICE);
    }
    if (mounted.current) onChanged();
  };
  const offer = async (appRoot: string) => {
    if (offering) return;
    setOffering(true);
    const operationId = operationIds.current.get(appRoot) ?? crypto.randomUUID();
    operationIds.current.set(appRoot, operationId);
    try {
      const result = await bridge().publishOwnerApp({
        action: "offer",
        workspaceId,
        appRoot,
        operationId,
      });
      operationIds.current.delete(appRoot);
      if (!mounted.current || result.kind !== "offered") return;
      // A retry can find the offer already answered. Only a waiting one can be taken back.
      showSuccess(
        {
          open: `Offered ${appRoot} to ${owner} for review.`,
          accepted: `${owner} accepted ${appRoot}.`,
          declined: `${owner} declined ${appRoot}.`,
          withdrawn: `You took ${appRoot} back. Offer it again to send it.`,
        }[result.state],
        result.state === "open" ? () => void takeBack(appRoot, result.proposalId) : undefined,
        undefined,
        undefined,
        undefined,
        NOTICE,
      );
    } catch (error) {
      if (mounted.current)
        reportError(`dohc could not offer ${appRoot}.`, error, null, undefined, NOTICE);
    } finally {
      if (mounted.current) {
        setOffering(false);
        onChanged();
      }
    }
  };
  const apps = found.value ?? [];
  return (
    <Menu
      label="Offer an app"
      open={open}
      onOpenChange={setOpen}
      width={260}
      trigger={(trigger) => (
        <SecondaryButton
          {...trigger}
          data-testid="shared-view-offer-app"
          disabled={props.disabled || offering}
        >
          {offering ? "Offering…" : "Offer an app"}
        </SecondaryButton>
      )}
      items={apps.map(({ appRoot }) => ({
        id: appRoot,
        label: appRoot,
        onSelect: () => void offer(appRoot),
      }))}
    >
      <p className={MENU_EMPTY}>
        {found.error
          ? "dohc could not list your apps. Close this and try again."
          : !found.value
            ? "Looking for your apps…"
            : apps.length
              ? `Sends the app’s files, not its data. ${owner} reviews it before it joins the canvas.`
              : "Apps you build on this canvas show here. Ask your agent to build one."}
      </p>
    </Menu>
  );
}
