import { useEffect } from "react";
import { accountWords } from "@dohc/interface-words/account";
import type { SignInNotEndedEvent } from "../../ipc/bridgeContract";
import { serverDisplayName } from "../../workspaces/cloudConfiguration";
import { bridge } from "../bridge";
import { SHELL_ERROR_MAX_CHARS, type ReportShellFailure } from "./useShellError";

/** The Notices row after a Disconnect that the server did not confirm. */
function signInNotEndedMessage(session: SignInNotEndedEvent): string {
  const toEnd = `To end it, open Settings in dohc on your phone or another computer, find this computer under ${accountWords.signedInDevices} by when it signed in, and remove it. Or reset your password to sign out every device.`;
  if (session !== null) {
    const server = serverDisplayName(session.serverUrl) ?? session.serverUrl;
    const named = `This computer is disconnected, but dohc could not confirm that with ${server}. The sign-in for ${session.email} may still be active there. ${toEnd}`;
    // A longer notice would lose its end, and one with a line break would lose all its words.
    if (named.length <= SHELL_ERROR_MAX_CHARS && !named.includes("\n")) return named;
  }
  return `This computer is disconnected, but dohc could not confirm that with its server. The sign-in it removed may still be active there. ${toEnd}`;
}

/** Tells the person when a sign-in Disconnect removed here may still be active on its server. */
export function useSignInNotEndedNotice(report: ReportShellFailure): void {
  useEffect(
    () =>
      bridge().onSignInNotEnded((session) => report({ message: signInNotEndedMessage(session) })),
    [report],
  );
}
