// dohc keeps the receiving account's id, not its email, so it can name only the
// account signed in now.
export function joinedByAnother(email: string | null | undefined): string {
  return email
    ? `This computer is signed in as ${email}, not the account the owner invited.`
    : "This computer is signed in to a different account than the one the owner invited.";
}

/** Why main refuses a received share's write under another account. */
export const JOINED_BY_ANOTHER_ACCOUNT = joinedByAnother(null);

/** Why a copy left from a membership takes no write. */
export const MEMBERSHIP_ENDED = "Your membership ended.";
