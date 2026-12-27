/** The conversation: messages, the run in progress, and the approval card as the only status while it is up. */

import { Fragment, type VNode } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { ArtifactMeta, ChatMessage } from "../api/types";
import type { ChatView } from "../state/chat";
import { ApprovalCard } from "./approval";
import { PerchMark } from "./icon";
import type { Client } from "../api/client";
import { FileCard } from "./files";
import { LiveRun, Message, dayLabel, liveOrder, newDay, reducedMotion } from "./message";

/**
 * How much of the final answer the live run already showed. The live text can start with what the
 * agent said while it worked ("Checking the page…"), so the answer is looked for inside it, not
 * only at its start; the finished reply then types on from there instead of starting over.
 */
export function shownAlready(live: string, answer: string): number {
  // The answer's opening, as long as it was shown: 40 characters down to 8 (shorter is chance).
  let base = 0;
  for (let len = Math.min(40, answer.length); len >= 8; len--) {
    const at = live.lastIndexOf(answer.slice(0, len));
    if (at >= 0) {
      base = at;
      break;
    }
  }
  let i = 0;
  while (i < answer.length && base + i < live.length && live[base + i] === answer[i]) i++;
  return i;
}

type ThreadProps = {
  client: Client;
  view: ChatView;
  onDecide: (approvalId: string, approved: boolean, login?: { username: string; password: string }, always?: true) => Promise<void> | void;
  onOpenArtifact: (meta: ArtifactMeta) => void;
  onBranch?: (message: ChatMessage) => void;
  selectedArtifact?: string | null;
  /** Called with the scroll position, for side chats that come back where they were. */
  onScroll?: (top: number) => void;
  error?: string | null;
  /** Shown when the chat has no messages; "" shows nothing, as while the chat is still loading. */
  empty: VNode | string;
};

export function Thread({ client, view, onDecide, onOpenArtifact, onBranch, selectedArtifact, onScroll, error, empty }: ThreadProps) {
  const box = useRef<HTMLDivElement>(null);
  const pad = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  /** The message just sent: it scrolls to the top and the reply grows below it, without the view following. */
  const anchor = useRef<string | null>(null);
  /** Whether the user scrolled by hand since the last message was sent; the view then stays put. */
  const moved = useRef(false);
  const seen = useRef<string | null>(null);
  /** The reply that just finished, and how much of its text the live run had already shown. */
  const fresh = useRef<{ id: string; from: number } | null>(null);
  const liveText = useRef("");
  /** The chat whose run was on screen at the last render. */
  const ranFor = useRef<string | null>(null);
  const chatId = view.chat?.id ?? null;
  const messages = view.chat?.messages ?? [];
  const run = view.run;
  const last = messages.at(-1);

  // While a run works, remember what it has said since its last step (where the answer streams in);
  // when it ends, its reply types on from there.
  if (run) {
    liveText.current = liveOrder(run.text, run.steps.length, run.marks).tail.trim();
    ranFor.current = chatId;
  } else if (ranFor.current !== null) {
    if (ranFor.current === chatId && last?.role === "assistant") fresh.current = { id: last.id, from: shownAlready(liveText.current, last.text) };
    ranFor.current = null;
  }

  // A chat opens where it was left (or at the bottom); nothing types or anchors from before.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const saved = view.chat?.scrollTop ?? 0;
    el.scrollTop = saved > 0 ? saved : el.scrollHeight;
    pinned.current = saved <= 0;
    anchor.current = null;
    fresh.current = null;
    seen.current = view.chat?.messages.at(-1)?.id ?? null;
    if (pad.current) pad.current.style.height = "0px";
  }, [chatId]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // A new message from the user: bring it to the top of the view, smoothly.
    if (last && last.id !== seen.current && last.role === "user" && seen.current !== null) {
      anchor.current = last.id;
      pinned.current = false;
      moved.current = false;
    }
    if (last) seen.current = last.id;
    fit();
  });

  // The live reply types its text and adds steps without this component rendering again, so the
  // view also re-fits whenever what is inside it changes, or the view itself changes size.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let frame = 0;
    const refit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    const watch = new MutationObserver(refit);
    watch.observe(el, { childList: true, subtree: true, characterData: true });
    // A narrower sidebar wraps the text taller; a view at the bottom stays there. This fits at once,
    // not on the next frame: rewrapped text makes the browser's scroll anchoring move the view, and
    // the scroll event that follows would otherwise read as the user leaving the bottom.
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(() => fit()) : null;
    resize?.observe(el);
    return () => {
      watch.disconnect();
      resize?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  /** Keeps the sent message at the top while its reply is short, then follows the reply's end. */
  function fit() {
    const el = box.current;
    if (!el) return;
    const target = anchor.current ? el.querySelector<HTMLElement>(`[data-id="${CSS.escape(anchor.current)}"]`) : null;
    if (target && pad.current) {
      // Room below the sent message so it can sit at the top while the reply is still short.
      const top = target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      const below = el.scrollHeight - pad.current.offsetHeight - top;
      pad.current.style.height = `${Math.max(0, el.clientHeight - below - 24)}px`;
      if (target.dataset.anchored !== "1") {
        target.dataset.anchored = "1";
        el.scrollTo({ top: Math.max(0, top - 12), behavior: reducedMotion() ? "instant" : "smooth" });
      } else if (below > el.clientHeight - 24 && !moved.current) {
        // The reply has outgrown the view: from here the view follows it, so new steps stay in sight.
        anchor.current = null;
        pinned.current = true;
        pad.current.style.height = "0px";
        // An instant scroll also ends the smooth one to the message, which would otherwise win.
        el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
      }
    } else if (pinned.current) el.scrollTop = el.scrollHeight;
  }

  // Stable while the artifacts are, so past messages skip re-rendering on every streamed token.
  const artifact = useCallback(
    (id: string) => {
      const meta = view.artifacts.find((a) => a.id === id);
      return meta ? <FileCard client={client} meta={meta} onOpen={onOpenArtifact} selected={selectedArtifact === id} /> : null;
    },
    [client, view.artifacts, selectedArtifact, onOpenArtifact],
  );
  return (
    <div
      class="thread"
      ref={box}
      aria-live="polite"
      // A reply typing in is read once it is done, not a few letters at a time; an approval card is read at once.
      aria-busy={Boolean(run && !run.approval)}
      onWheel={() => void (moved.current = true)}
      onTouchMove={() => void (moved.current = true)}
      onKeyDown={(e) => void (/^(PageUp|PageDown|ArrowUp|ArrowDown|Home|End| )$/.test(e.key) && (moved.current = true))}
      onScroll={(e) => {
        const el = e.currentTarget as HTMLDivElement;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        onScroll?.(Math.round(el.scrollTop));
      }}
    >
      {messages.length === 0 && !run && empty ? (
        <div class="empty">
          <PerchMark size={32} bare />
          {typeof empty === "string" ? <p>{empty}</p> : empty}
        </div>
      ) : null}
      {messages.map((m, i) => (
        <Fragment key={m.id}>
          {newDay(m.time, messages[i - 1]?.time) && dayLabel(m.time) && <p class="day">{dayLabel(m.time)}</p>}
          <Message message={m} artifact={artifact} onBranch={onBranch} typeFrom={fresh.current?.id === m.id ? fresh.current.from : undefined} />
        </Fragment>
      ))}
      {run && <LiveRun key={run.runId} text={run.text} steps={run.steps} marks={run.marks} waiting={Boolean(run.approval)} since={run.startedAt} />}
      {run?.approval && <ApprovalCard key={run.approval.id} card={run.approval} onDecide={(ok, login, always) => onDecide(run.approval!.id, ok, login, always)} />}
      {error && (
        <div class="note error" role="alert">
          {error}
        </div>
      )}
      <div ref={pad} class="thread-pad" aria-hidden="true" />
    </div>
  );
}
