import { useRef, useState } from "react";
import { namedRequest } from "./namedRecipient";

type Account = { id: string; name: string };
type Pending = "account" | "sign-in" | "sign-out" | "open" | null;
const SIGN_OUT_FAILED = "dohc could not sign you out. Retry sign-out.";

export function useNamedAccount(enabled: boolean, clear: () => void) {
  const [account, setAccount] = useState<Account | null>(null);
  const [pending, setPending] = useState<Pending>(enabled ? "account" : null),
    [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const start = (work: Exclude<Pending, null>) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPending(work);
    setError(null);
    return controller;
  };
  const finish = (controller: AbortController, message: string | null) => {
    if (controller.signal.aborted || request.current !== controller) return;
    setPending(null);
    if (message) setError(message);
  };
  const signOut = () => {
    const controller = start("sign-out");
    void namedRequest("/api/account/sign-out", controller.signal, {}).then(
      () => {
        if (!controller.signal.aborted && request.current === controller) {
          setAccount(null);
          clear();
        }
        finish(controller, null);
      },
      () => finish(controller, SIGN_OUT_FAILED),
    );
  };
  const stop = (message: string) => {
    request.current?.abort();
    request.current = null;
    setPending(null);
    clear();
    setError(message);
  };
  const actions = account && (
    <div className="header-actions">
      <span>{account.name}</span>
      <button
        disabled={pending === "sign-out"}
        className="handoff-button secondary"
        onClick={signOut}
      >
        Sign out
      </button>
    </div>
  );
  return { account, setAccount, pending, error, request, start, finish, stop, actions };
}
