import type { Conversation, ConversationState } from "@dellivery/shared";

const ALLOWED_TRANSITIONS: Record<ConversationState, readonly ConversationState[]> = {
  new: ["active", "opted_out", "closed"],
  active: ["awaiting_customer", "human_takeover", "resolved", "opted_out", "closed"],
  awaiting_customer: ["active", "human_takeover", "resolved", "opted_out", "closed"],
  human_takeover: ["active", "resolved", "opted_out", "closed"],
  resolved: ["closed", "opted_out"],
  opted_out: ["closed"],
  closed: ["opted_out"]
};

export class InvalidConversationTransitionError extends Error {
  constructor(from: ConversationState, to: ConversationState) {
    super(`Conversation cannot transition from ${from} to ${to}`);
    this.name = "InvalidConversationTransitionError";
  }
}

export function transitionConversation(
  conversation: Conversation,
  next: ConversationState,
  now: Date = new Date()
): Conversation {
  if (!ALLOWED_TRANSITIONS[conversation.state].includes(next)) {
    throw new InvalidConversationTransitionError(conversation.state, next);
  }
  return {
    ...conversation,
    state: next,
    updatedAt: now.toISOString()
  };
}
