import { useEffect } from "react";
import type { SignInNotEndedEvent } from "../../ipc/bridgeContract";
import { serverDisplayName } from "../../workspaces/cloudConfiguration";
import { bridge } from "../bridge";

/** The Notices row after a Disconnect that the server did not confirm. */
export function signInNotEndedMessage({ serverUrl, email }: SignInNotEndedEvent): string {
  const server = serverDisplayName(serverUrl) ?? serverUrl;
  return `This computer is disconnected, but dohc could not confirm that with ${server}. The sign-in for ${email} may still be active there. To end it, open Settings › Sessions in dohc on your phone, or reset your password to sign out every device.`;
}

/** Tells the person when a sign-in Disconnect removed here may still be active on its server. */
export function useSignInNotEndedNotice(report: (message: string) => void): void {
  useEffect(
    () => bridge().onSignInNotEnded((session) => report(signInNotEndedMessage(session))),
    [report],
  );
}
