import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { bridge } from "./bridge";
import { ConfirmDialog } from "./ui/ConfirmDialog";

export interface ExternalLinkOpenOptions {
  /** Always prompt regardless of workspace settings (e.g. received-share content). */
  forceConfirm?: boolean;
}

type Ask = (url: string, options?: ExternalLinkOpenOptions) => Promise<boolean>;

// One gate for the whole renderer, because every external open already funnels
// through openLinkExternally. Mounting ExternalLinkConfirm installs it; nothing
// else may open a URL outside dohc.
let ask: Ask | null = null;

/** Answers whether an external open may proceed. True when no workspace shell
 *  is mounted — those surfaces have no workspace, so no per-workspace setting
 *  applies to them. */
export function confirmExternalOpen(
  url: string,
  options?: ExternalLinkOpenOptions,
): Promise<boolean> {
  return ask ? ask(url, options) : Promise.resolve(true);
}

/** Asks the user before a link opens outside dohc, when `alwaysConfirm` is set
 *  (e.g. a received share), `options.forceConfirm` is requested by the caller,
 *  or the workspace's `privacy.confirmExternalLinks` setting is on. The setting
 *  is read at click time so a toggle in Settings takes effect on the very next
 *  link. */
export function ExternalLinkConfirm(props: { workspaceId: string; alwaysConfirm?: boolean }) {
  const [pending, setPending] = useState<{ url: string; forced: boolean } | null>(null);
  const resolveRef = useRef<((open: boolean) => void) | null>(null);

  function settle(open: boolean): void {
    resolveRef.current?.(open);
    resolveRef.current = null;
    setPending(null);
  }

  useEffect(() => {
    let cancelled = false;
    const workspaceId = props.workspaceId;
    const alwaysConfirm = props.alwaysConfirm === true;
    const promptUser = (next: string, forced: boolean) => {
      if (cancelled) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        // A second link while one waits: the older question loses.
        resolveRef.current?.(false);
        resolveRef.current = resolve;
        setPending({ url: next, forced });
      });
    };
    ask = (next, options) => {
      const forced = alwaysConfirm || options?.forceConfirm === true;
      if (forced) return promptUser(next, true);
      return (
        bridge()
          .getWorkspaceSettings({ workspaceId })
          .then(
            (result) =>
              result.source === "recovered" || result.settings.privacy.confirmExternalLinks,
          )
          // An unreadable or failed settings read asks rather than opening silently.
          .catch(() => true)
          .then((confirm) => {
            if (cancelled) return false;
            return confirm ? promptUser(next, false) : true;
          })
      );
    };
    return () => {
      cancelled = true;
      ask = null;
      resolveRef.current?.(false);
      resolveRef.current = null;
      setPending(null);
    };
  }, [props.workspaceId, props.alwaysConfirm]);

  if (pending === null) return null;
  return (
    <ConfirmDialog
      icon={ExternalLink}
      title="Open this link outside dohc?"
      confirmLabel="Open link"
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
      testId="external-link-confirm"
      cancelTestId="external-link-confirm-cancel"
      confirmTestId="external-link-confirm-open"
    >
      <p
        data-testid="external-link-confirm-url"
        className="break-all font-mono text-xs leading-5 text-ink"
      >
        {pending.url}
      </p>
      <p className="text-xs leading-5">
        {pending.forced
          ? "dohc opens this link in another app."
          : "dohc opens this link in another app. You can turn this prompt off in Settings."}
      </p>
    </ConfirmDialog>
  );
}
