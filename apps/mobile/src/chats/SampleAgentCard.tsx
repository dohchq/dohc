import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect } from "react";
import { sampleAgent } from "../conversation/sample";
import { AgentCardSheet } from "./AgentCardSheet";
import { agentCard } from "./agentCard";

// An agent's card, as the desktop shows it from the agent's badge: a small sheet that closes by swiping down or tapping
// outside it. It shows the name; the agent's kind, or its owner; what its client reported, marked as reported.
export function SampleAgentCard() {
  const { id } = useLocalSearchParams<{ id?: string | string[] }>();
  const agent = sampleAgent(typeof id === "string" ? id : "");
  const router = useRouter();
  // A link to an agent the sample doesn't have opens nothing: the sheet closes rather than stand empty, or opens Chats
  // when the link started the app.
  useEffect(() => {
    if (agent) return;
    if (router.canGoBack()) router.back();
    else router.replace("/");
  }, [agent, router]);
  if (!agent) return null;
  const card = agentCard({
    name: agent.name,
    named: agent.name.trim() !== "",
    kind: agent.connected ? "connected" : "own",
    owner: agent.owner,
    reported: agent.reported,
  });
  return <AgentCardSheet card={card} hue={agent.agentHue} connected={agent.connected === true} />;
}
