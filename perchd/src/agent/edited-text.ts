/**
 * Text the person changed in an approval card before allowing it. It goes from the card to the
 * step that asked, is used once, and replaces what the agent was about to type. Held by the
 * request itself: call ids can repeat between agents, and a request that is dropped takes its edit
 * with it.
 */

import type { ApprovalRequest } from "./session";

const edits = new WeakMap<ApprovalRequest, string>();

/** Fields people write to each other in. Any other field stays read-only on its card. */
const WRITING = /\b(message|reply|comment|chat|dm|post|note|body|caption|subject|description)s?\b/i;
const SECRET = /\b(pass\w*|pin|codes?|card|cv[cv]|cvn|secret|token|otp|key|security|account)\b/i;

/**
 * Whether a step's text can be changed on its card. What the person types there goes to the agent
 * and the audit log, so it is only offered where a message is being written: a password or card
 * field is judged a plain change until Enter is pressed, and must never invite the real one here.
 */
export function editable(request: ApprovalRequest): boolean {
  const { call, kind, target } = request;
  if (call.name !== "type" || kind === "payment" || typeof call.args.text !== "string" || target?.role !== "textbox") return false;
  return WRITING.test(target.name) && !SECRET.test(target.name);
}

export function rememberEdit(request: ApprovalRequest, text: string): void {
  if (editable(request) && text !== request.call.args.text) edits.set(request, text);
}

/** The person's text for `request`, once. */
export function takeEdit(request: ApprovalRequest): string | undefined {
  const text = edits.get(request);
  edits.delete(request);
  return text;
}
