/**
 * Runs Guard's second look (agent/guard-check.ts) for a chat's run or an outside agent, and
 * remembers what it settled. Null means the approval card shows.
 */

import type { GuardCheckInput, GuardVerdict } from "../agent/guard-check";
import type { ApprovalRequest } from "../agent/session";

export type CheckAction = (input: GuardCheckInput, signal: AbortSignal) => Promise<GuardVerdict>;
/** What the user asked for, and the agent message their latest answers. */
export type Asked = { asks: readonly string[]; replyTo?: string };

/** How long the second look may take before the card shows. */
export const GUARD_CHECK_MS = 12_000;
const MAX_NAME = 60;

/**
 * Handing in is often done many times over in one task (each answer of a practice set), so once the
 * user or the second look has settled it for a site it is not asked about again in the same run.
 * Null for everything else: each send, deletion or booking is looked at on its own.
 */
export function settledKey(request: ApprovalRequest): string | null {
  if (!request.guardOnly || request.effect !== "hand-in") return null;
  return `${request.site}\n${request.target?.name ?? request.summary}`;
}

/** The step line for an action the second look let through, or null when the user should be asked. */
export async function secondLook(check: CheckAction | undefined, asked: Asked, request: ApprovalRequest, signal: AbortSignal): Promise<string | null> {
  if (!check || !request.guardOnly || !asked.asks.length) return null;
  try {
    const verdict = await check(
      { asks: asked.asks, ...(asked.replyTo ? { replyTo: asked.replyTo } : {}), action: request.summary, site: request.site, ...(request.effect ? { effect: request.effect } : {}) },
      AbortSignal.any([signal, AbortSignal.timeout(GUARD_CHECK_MS)]),
    );
    return verdict.allow ? wentAhead(request, verdict.reason) : null;
  } catch {
    // No model, no answer in time, or a refusal: the user decides.
    return null;
  }
}

export function wentAhead(request: ApprovalRequest, reason = ""): string {
  const name = request.target?.name?.trim() || request.summary;
  return `Went ahead with "${name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name}"${reason ? `: ${reason}` : ""}`;
}
