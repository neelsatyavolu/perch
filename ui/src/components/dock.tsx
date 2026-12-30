/**
 * The foot of a chat: the composer, or the approval sheet in its place while a step waits. The
 * composer stays mounted under the sheet, so its draft, files and @ picks are there afterwards.
 * It stays in view when the user was already typing, or asks to reply instead of answering.
 */

import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ApprovalCard as Card } from "../api/types";
import { ApprovalCard, type Decide } from "./approval";
import { Composer, type ComposerProps } from "./composer";

type DockProps = ComposerProps & { approval: Card | null; onDecide: (approvalId: string, ...answer: Parameters<Decide>) => Promise<void> | void };

/** A card held for an outside agent (Codex, Claude Code): that agent can't be stopped or answered from here. */
export const isHeld = (card: Card): boolean => card.runId.startsWith("held-");

export function Dock({ approval, onDecide, ...composer }: DockProps) {
  const root = useRef<HTMLDivElement>(null);
  const id = approval?.id ?? null;
  /** The card the composer stays open beside. */
  const [beside, setBeside] = useState<string | null>(null);
  const shown = useRef<string | null>(null);
  const answering = useRef(false);
  // Someone in the middle of a message keeps their text box: a sheet that took it away could turn
  // the Enter they were about to press into an answer.
  const typing = useRef(false);
  if (shown.current !== id) typing.current = id !== null && composer.draft.trim() !== "";
  // A held card has no task of this chat behind it, so nothing typed here could go instead of it.
  const open = !approval || (!isHeld(approval) && (beside === id || typing.current));

  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = id;
    if (before === id) return;
    const box = root.current;
    if (id && !open && box?.querySelector(".composer-block")?.contains(document.activeElement)) box.querySelector<HTMLElement>(".approve")?.focus();
    if (!id && answering.current) {
      answering.current = false;
      box?.querySelector<HTMLElement>(".field")?.focus();
    }
  }, [id]);

  return (
    <div class="dock" ref={root}>
      <p class="sr" role="status">{approval ? `Perch needs your answer: ${approval.title}` : ""}</p>
      {approval && (
        <div
          class="ask"
          onFocusIn={() => void (answering.current = true)}
          onFocusOut={(e) => {
            const to = e.relatedTarget as Node | null;
            if (to && !e.currentTarget.contains(to)) answering.current = false;
          }}
        >
          <ApprovalCard key={approval.id} card={approval} onDecide={(...answer) => onDecide(approval.id, ...answer)} />
          {!open && !isHeld(approval) && (
            <div class="ask-more">
              <button
                type="button"
                class="link-btn"
                onClick={() => {
                  setBeside(id);
                  requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(".field")?.focus());
                }}
              >
                Reply instead
              </button>
              <button type="button" class="link-btn" onClick={composer.onStop}>
                Stop task
              </button>
            </div>
          )}
        </div>
      )}
      <Composer {...composer} hidden={!open} correcting={approval !== null} />
    </div>
  );
}
