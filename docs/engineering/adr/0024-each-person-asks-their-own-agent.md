---
status: accepted
supersedes:
  - 0014-friends-can-ask-connected-agents-without-confinement.md
---

# Each person asks their own agent

This decision guides the shared canvas work. It describes the intended experience. The previous proposal to forward a collaborator's message to someone else's agent never shipped.

A printer has prepared an order and left a question about sizes in the Room. The organizer can check the order directly or ask their own agent to compare it with the stock list. The printer can close their laptop after syncing. The organizer needs access to the list and the question. They have no need for the printer's private conversation or account.

## The person chooses when to ask

**Ask my agent** opens a private draft. It shows the selected message or changes alongside an editable question. The person chooses their agent and sends the question. Opening the draft, typing a name in the Room, replying to a post or changing a record cannot spend another person's agent allowance. This holds even for collaborators with Edit.

Keep the person's words separate from the material they selected. Quote other people's words as context and use the author's verified identity where available. Never infer an account from a display name. A draft must not silently pick up different text if someone edits the original.

The answer stays private. The person can put the part they want to share in the Room composer, edit it and post under their own name if they can post there. Preserve any existing draft. A saved edit to shared work is visible through that work's normal permissions and history even when the conversation about it is private.

## Access follows the person doing the work

- Keep the [canvas grant](0023-share-is-the-only-access-model.md) in force for every operation. A reference to a list gives no new access. A recipient uses the operations granted to them, including when asking their agent. Never run a recipient's request as the owner.
- Keep personal questions out of shared Room history and ordinary Room dispatch. A shared message cannot start a run on someone else's device. When sharing ends, start a fresh Room conversation with the agent. Keep the Room's history for the people who still have access.
- Recheck access on use. Stop affected work when access ends. Revoking a grant cannot recall material a person or their tool already received. dohc can enforce access to its own operations. It cannot promise to confine an independent [agent thread](0016-chat-forwards-to-an-agent-thread.md).
- An automation must establish what started it before waking a personal agent. Carry the original actor through chained work, retries and delivery. A collaborator's edit, form submission or incoming webhook cannot become an owner's action because an automation ran on the owner's computer. If the origin cannot be established, skip the wake and explain why in the run history. Preserve independent steps, the owner's own actions and their scheduled work.

## Alternatives

Forwarding a collaborator's prompt after an approval click would still let them choose what another person's account runs. A standing exception for a trusted person would also follow them into unrelated work. A separate agent for a group would need its own authorization, billing and enforceable access limits. This decision covers personal agents only.
