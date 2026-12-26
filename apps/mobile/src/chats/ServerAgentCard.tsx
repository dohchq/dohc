import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";
import { useAccountStatus, useAccountStores } from "../account/AccountProvider";
import { AgentCardSheet, readAgentCard } from "./AgentCardSheet";
import { agentCardWords } from "@dohc/interface-words/notices";
import { agentCard } from "./agentCard";

// An agent's card from a message's byline, in a signed-in build: looks up the tapped author in memory scoped to the
// active workspace store instance, so URL params or account/workspace switches cannot spoof or reopen another card.
// Server chat reads do not yet carry an authoritative connected/own flag, so the card uses kind "unknown" (no kind
// line) and shows what the client reported, marked as reported.
export function ServerAgentCard() {
  const params = useLocalSearchParams<{ card?: string | string[] }>();
  const { state } = useAccountStatus();
  const { data } = useAccountStores();
  const router = useRouter();
  const cardKey = typeof params.card === "string" ? params.card : undefined;
  const author = readAgentCard(cardKey, data?.instance);
  const name = author?.name.trim() ? author.name : undefined;
  const open = state.status === "signed-in" && author !== undefined && name !== undefined;
  useEffect(() => {
    if (open || state.status === "loading") return;
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [open, state.status, router]);
  if (!open || !author || name === undefined) return null;
  const card = agentCard({
    name,
    named: name !== agentCardWords.unnamed,
    kind: "unknown",
    ...(author.reported ? { reported: author.reported } : {}),
  });
  return <AgentCardSheet card={card} hue={author.agentHue} connected={author.connected === true} />;
}
