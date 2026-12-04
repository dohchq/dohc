import { FORMAT_TWO_NOTES_HEADER } from "@dohc/workspace-contracts/relay-values";
import { RELAY_API_VERSIONS, engineApiMinimum } from "./apiVersion";

export function vouchesForFormatTwoNotes(): boolean {
  return (engineApiMinimum() ?? RELAY_API_VERSIONS.min) >= 2;
}

export function vouchedForFormatTwoNotes(answer: Response): Response {
  const vouched = new Response(answer.body, answer);
  vouched.headers.set(FORMAT_TWO_NOTES_HEADER, "1");
  return vouched;
}
