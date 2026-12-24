import { useEffect } from "react";
import { accountWords } from "@dohc/interface-words/account";
import type { SignInNotEndedEvent } from "../../ipc/bridgeContract";
import { serverDisplayName } from "../../workspaces/cloudConfiguration";
import { bridge } from "../bridge";
import type { ReportShellFailure } from "./useShellError";

/** The Notices row after a Disconnect that the server did not confirm. */
function signInNotEndedMessage({ serverUrl, email }: SignInNotEndedEvent): string {
  const server = serverDisplayName(serverUrl) ?? serverUrl;
  return `This computer is disconnected, but dohc could not confirm that with ${server}. The sign-in for ${email} may still be active there. To end it, open Settings in dohc on your phone or another computer, find this computer under ${accountWords.signedInDevices} by when it signed in, and remove it. Or reset your password to sign out every device.`;
}

/** Tells the person when a sign-in Disconnect removed here may still be active on its server. */
export function useSignInNotEndedNotice(report: ReportShellFailure): void {
  useEffect(
    () =>
      bridge().onSignInNotEnded((session) => report({ message: signInNotEndedMessage(session) })),
    [report],
  );
}
