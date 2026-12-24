import { Fragment, type ReactNode, useEffect } from "react";
import { ListAccountContext, startListAccount, useListAccount } from "./listAccount";

/**
 * Wraps each place that shows a list. Everything below it, dialogs included, is mounted for one account and goes
 * before another's opens, so no page ever changes hands.
 */
export function AccountGate({ pending, children }: { pending?: ReactNode; children: ReactNode }) {
  useEffect(startListAccount, []);
  const { phase, account, generation } = useListAccount();
  if (phase !== "open") return pending ?? null;
  return (
    <ListAccountContext value={account}>
      <Fragment key={generation}>{children}</Fragment>
    </ListAccountContext>
  );
}
