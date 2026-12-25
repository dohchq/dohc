import { chatWords } from "@dohc/interface-words/notices";
import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { CopyButton } from "../ui/CopyButton";
import { SecondaryButton } from "../ui/controls";
import { PendingStateAt } from "../ui/PendingState";
import { usePendingPhase } from "../ui/useShownAfter";
import { useRefused } from "../useRefused";
import { WorkLinkText } from "./workReferences";
import {
  pendingSendStatus,
  usePendingSends,
  type PendingSend,
  type PendingSendStore,
} from "./pendingSends";

export function PendingSendRows(props: {
  show: (row: PendingSend) => boolean;
  testIdPrefix: string;
  className?: string;
}) {
  const store = usePendingSends();
  const rows = store.rows().filter((row) => store.visible(row) && props.show(row));
  if (rows.length === 0) return null;
  return (
    <ul
      data-testid={`${props.testIdPrefix}-pending`}
      className={`flex flex-col gap-2 ${props.className ?? ""}`}
    >
      {rows.map((row) => (
        <PendingSendRow key={row.id} row={row} store={store} testIdPrefix={props.testIdPrefix} />
      ))}
    </ul>
  );
}

function PendingSendRow(props: {
  row: PendingSend;
  store: PendingSendStore;
  testIdPrefix: string;
}) {
  const { row, store } = props;
  const [discarding, setDiscarding] = useState(false);
  const { held, unread, status } = pendingSendStatus(row);
  const phase = usePendingPhase(held && !unread);
  const settles = row.state === "failed" || held;
  const item = useRef<HTMLLIElement>(null);
  useRefused(item, row.state === "failed" && !!row.refused);
  return (
    <li
      ref={item}
      data-testid={`${props.testIdPrefix}-pending-row`}
      data-state={row.state}
      className="rounded-lg border border-line bg-panel-2 px-3 py-2 text-[13px]"
    >
      <p className="m-0 line-clamp-4 whitespace-pre-wrap break-words text-ink">
        <WorkLinkText text={row.body} interactive={false} />
      </p>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted">
        {held && !unread ? (
          <PendingStateAt
            label={status}
            stalled="Your account is still changing."
            slow="Waiting for your account."
            phase={phase === "quiet" ? "shown" : phase}
          />
        ) : (
          <span role={row.state === "failed" ? "alert" : "status"} className="min-w-0 flex-1">
            {status}
          </span>
        )}
        {settles ? <CopyButton label={chatWords.copyMessage} getText={() => row.body} /> : null}
        {row.state === "failed" || unread ? (
          <SecondaryButton
            size="row"
            data-testid={`${props.testIdPrefix}-pending-retry`}
            onClick={() => store.retry(row.id)}
          >
            Try again
          </SecondaryButton>
        ) : null}
        {settles ? (
          <SecondaryButton
            size="row"
            data-testid={`${props.testIdPrefix}-pending-discard`}
            onClick={() => setDiscarding(true)}
          >
            {chatWords.discard}
          </SecondaryButton>
        ) : null}
      </div>
      {discarding ? (
        <ConfirmDialog
          title={chatWords.discardTitle}
          icon={Trash2}
          intent="danger"
          confirmLabel={chatWords.discard}
          onCancel={() => setDiscarding(false)}
          onConfirm={() => store.discard(row.id)}
          testId={`${props.testIdPrefix}-pending-discard-dialog`}
          cancelTestId={`${props.testIdPrefix}-pending-discard-cancel`}
          confirmTestId={`${props.testIdPrefix}-pending-discard-confirm`}
        >
          {row.maySent ? chatWords.maySend : chatWords.notSent}
        </ConfirmDialog>
      ) : null}
    </li>
  );
}
