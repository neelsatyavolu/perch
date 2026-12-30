/** One chat message: the user's bubble, or a reply with its steps, text, artifacts and actions. */

import { Fragment, type VNode } from "preact";
import { memo } from "./memo";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ChatMessage, TabInfo } from "../api/types";
import { Icon } from "./icon";
import { Markdown } from "./markdown";
import { copyText } from "./copy-text";
import { SiteIcon, webHost } from "./site";

/** A step as saved; chats from before step details have plain labels. */
type StepLike = string | { label: string; detail?: string; output?: string };
type StepItem = { label: string; detail?: string; output?: string };
const asStep = (s: StepLike): StepItem => (typeof s === "string" ? { label: s } : s);

/** One step: its label, and when it ran code or a query, a box with that and what came back. */
function StepRow({ step, current }: { step: StepItem; current?: boolean }) {
  const [open, setOpen] = useState(false);
  const more = Boolean(step.detail || step.output);
  const cls = current ? "step current" : "step";
  const mark = <span class="step-m" aria-hidden="true">{current ? <span class="dot live" /> : <Icon name="check" size={14} />}</span>;
  if (!more) return <li class={cls}>{mark}<span class="step-l"><span title={step.label}>{step.label}</span></span></li>;
  return (
    <li class={cls}>
      {mark}
      <button type="button" class="step-l more" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span title={step.label}>{step.label}</span>
        <Icon name="down" size={12} />
      </button>
      {open && (
        <div class="step-box">
          {step.detail && <pre class="step-in">{step.detail}</pre>}
          {step.output && <pre class="step-out">{step.output}</pre>}
        </div>
      )}
    </li>
  );
}

/** `notes[i]`: what the agent said just before step i, shown above it in the list. */
export function StepList({ steps, notes = [], live = false }: { steps: StepItem[]; notes?: string[]; live?: boolean }) {
  return (
    <ul class={live ? "steplist now" : "steplist"}>
      {steps.map((s, i) => (
        <Fragment key={i}>
          {notes[i] && (
            <li class={live && i === steps.length - 1 ? "note latest" : "note"}>
              <Markdown text={notes[i]} />
            </li>
          )}
          <StepRow step={s} current={live && i === steps.length - 1} />
        </Fragment>
      ))}
    </ul>
  );
}

/** A length of time in words: "26 seconds", "2 min 5 s". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} ${s === 1 ? "second" : "seconds"}`;
  return s < 3600 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** Steps folded into "7 steps in 26 seconds" until opened; `done` puts a check before them. */
export function Steps({ steps: raw, open: initial = false, seconds, done = false }: { steps: StepLike[]; open?: boolean; seconds?: number; done?: boolean }) {
  const [open, setOpen] = useState(initial);
  if (!raw.length) return null;
  const steps = raw.map(asStep);
  return (
    <div class="steps-wrap">
      <button type="button" class="steps" aria-expanded={open} onClick={() => setOpen(!open)}>
        {done && <span class="step-m"><Icon name="check" size={14} /></span>}
        <span>{`${steps.length} ${steps.length === 1 ? "step" : "steps"}${seconds ? ` in ${duration(seconds)}` : ""}`}</span>
        <Icon name="right" size={14} />
      </button>
      {open && <StepList steps={steps} />}
    </div>
  );
}

export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const pageHidden = () => typeof document !== "undefined" && document.hidden;

/** The slowest reveal, in characters a second, for the last few characters of a backlog. */
const TYPE_MIN_CPS = 120;
/** How fast a backlog drains: about 13% of it a frame at 60fps, so it never falls far behind. */
const TYPE_TAU_MS = 120;

/**
 * How many more characters to reveal after `ms` with `behind` still hidden: a share of the backlog,
 * by elapsed time rather than frames, so slow frames or a page coming back catch up at once.
 */
export function typeStep(behind: number, ms: number): number {
  if (behind <= 0) return 0;
  const dt = Math.max(0, ms);
  const share = Math.ceil(behind * (1 - Math.exp(-dt / TYPE_TAU_MS)));
  return Math.min(behind, Math.max(1, share, Math.ceil((TYPE_MIN_CPS * dt) / 1000)));
}

/**
 * `text` revealed a little each frame, so an answer that arrives in one piece reads as typed. Only
 * ever moves forward; shows everything at once with reduced motion or while the page is hidden.
 */
export function useTyped(text: string, from: number | null): string {
  const [n, setN] = useState(from === null || reducedMotion() ? text.length : from);
  const lastFrame = useRef(0);
  const shown = Math.min(n, text.length);
  useEffect(() => {
    if (shown >= text.length) {
      lastFrame.current = 0;
      return;
    }
    const all = () => setN((k) => Math.max(k, text.length));
    if (pageHidden()) return all();
    const id = requestAnimationFrame((now) => {
      const ms = lastFrame.current ? now - lastFrame.current : 16;
      lastFrame.current = now;
      setN((k) => Math.max(k, Math.min(text.length, k + typeStep(text.length - k, ms))));
    });
    const onHide = () => pageHidden() && all();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [text, shown]);
  return text.slice(0, shown);
}

/** A first reply's `Title:` line names the chat; it isn't part of the answer, even half-streamed. */
const TITLE_LINE = /^\s*\**\s*title\s*:[^\n]*(\n+|$)/i;

/**
 * A live run's text in order with its steps: `notes[i]` is what the agent said just before step i,
 * and `tail` what it has said since the last step (more narration, or the answer coming in).
 */
export function liveOrder(text: string, count: number, marks: readonly number[] = []): { notes: string[]; tail: string } {
  let at = text.match(TITLE_LINE)?.[0].length ?? 0;
  const notes = Array.from({ length: count }, (_, i) => {
    const end = Math.min(text.length, Math.max(at, marks[i] ?? 0));
    const note = text.slice(at, end).trim();
    at = end;
    return note;
  });
  return { notes, tail: text.slice(at).replace(/^\s+/, "") };
}

/** The time in the user's own clock style, such as "2:09 AM" or "02:09". */
export function time(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** The divider above a day's first message: "Today 9:41 AM", "Yesterday 10:52 PM", "Nov 9 8:05 AM" (with the year when it is not this one). */
export function dayLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const day =
    dayKey(d) === dayKey(today)
      ? "Today"
      : dayKey(d) === dayKey(yesterday)
        ? "Yesterday"
        : d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
  // The time is on each message's hover row; the divider names the day only.
  return day;
}

/** True when `iso` falls on a different calendar day from `prev` (or there is no `prev`). */
export function newDay(iso: string, prev?: string): boolean {
  if (!prev) return true;
  const a = new Date(iso);
  const b = new Date(prev);
  return Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) ? false : dayKey(a) !== dayKey(b);
}

const MARKERS = /\[\[artifact:([^\]]+)\]\]/g;

/** The files a reply made, in the order it gave them; they show together at its end. */
export function fileIds(message: ChatMessage): string[] {
  return [...new Set([...[...message.text.matchAll(MARKERS)].map((m) => m[1]!), ...(message.artifacts ?? [])])];
}

/** Files show under the reply, not where the reply mentioned them. */
const noInline = () => null;

type MessageProps = {
  message: ChatMessage;
  /** For the reply that just finished: how much of its text was already on screen; the rest types out. */
  typeFrom?: number;
  artifact: (id: string) => VNode | null;
  onBranch?: (message: ChatMessage) => void;
};

/** Memoized: a streamed token re-renders the thread, not every past reply's Markdown. */
export const Message = memo(function Message({ message, artifact, onBranch, typeFrom }: MessageProps) {
  const [copied, setCopied] = useState(false);
  const typed = useTyped(message.role === "assistant" ? message.text : "", typeFrom ?? null);
  const files = message.role === "assistant" ? fileIds(message) : [];
  const copy = async () => {
    try {
      await copyText(message.text.replace(/\[\[artifact:[^\]]+\]\]\n?/g, ""));
    } catch {
      return; // Not copied, so the button does not say it was.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const copyButton = (what: string) => (
    <button type="button" class="ib" aria-label={copied ? "Copied" : `Copy ${what}`} title={copied ? "Copied" : "Copy"} onClick={() => void copy()}>
      <Icon name={copied ? "check" : "copy"} size={14} />
    </button>
  );
  if (message.role === "user") {
    return (
      <div class="me-row" data-id={message.id}>
        <span class="me-actions">{copyButton("message")}</span>
        <div class="me">
          {message.scheduled && <span class="me-sched">Sent on schedule</span>}
          {message.text}
          {message.attachments?.length ? (
            <span class="me-files">{message.attachments.map((f) => <span class="chip file" key={f.id}><span class="chip-t">{f.name}</span></span>)}</span>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <div class="reply" data-id={message.id}>
      <Steps steps={message.steps ?? []} seconds={message.seconds} done={!message.stopped && !message.error} />
      {typed && <Markdown text={typed} renderArtifact={noInline} />}
      {files.length > 0 && <div class="reply-files">{files.map((id) => <Fragment key={id}>{artifact(id)}</Fragment>)}</div>}
      {message.stopped && <div class="note">Stopped</div>}
      {message.error && (
        <div class="note error" role="alert">
          {message.error}
        </div>
      )}
      <div class="meta-row">
        {copyButton("reply")}
        {onBranch && (
          <button type="button" class="ib" aria-label="Branch from here" title="Branch from here" onClick={() => onBranch(message)}>
            <Icon name="branch" size={14} />
          </button>
        )}
        <span class="mono">{time(message.time)}</span>
      </div>
    </div>
  );
});

/** Steps shown while a run works; earlier ones fold behind "Show N earlier steps". */
const LIVE_STEPS = 6;

/** The site a task is on: the last address a step opened, else the page the message was sent from. */
export function workSite(steps: readonly StepLike[], page?: TabInfo | null): string {
  const opened = steps.map((s) => webHost(asStep(s).detail)).filter(Boolean).at(-1);
  return opened ?? webHost(page?.url);
}

/** The text since the last step, typing out; a new one starts with each step. */
function LiveText({ text }: { text: string }) {
  const typed = useTyped(text, 0);
  return typed ? <Markdown text={typed} /> : null;
}

/**
 * The run in progress: its steps as a list, done ones checked and the current one marked, with what
 * the agent said before each step above it, then what it has said since the last step, then where
 * it is working and for how long. Older
 * steps fold away once the list gets long. While an approval waits, every step folds into one line
 * so the approval is what the eye lands on.
 */
type LiveRunProps = {
  text: string;
  steps: StepLike[];
  marks?: readonly number[];
  waiting: boolean;
  since?: string;
  /** The page the message was sent from. */
  page?: TabInfo | null;
  /** Shows the tab the task works in; left out when that is the page the user is on. */
  onWatch?: () => void;
};
export function LiveRun({ text, steps: raw, marks, waiting, since, page, onWatch }: LiveRunProps) {
  const start = useRef(since ? Date.parse(since) || Date.now() : Date.now());
  const [now, setNow] = useState(Date.now());
  const [all, setAll] = useState(false);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  const steps = raw.map(asStep);
  const { notes, tail } = liveOrder(text, steps.length, marks);
  const site = workSite(steps, page);
  const hidden = all ? 0 : Math.max(0, steps.length - LIVE_STEPS);
  return (
    <div class="reply live">
      {waiting ? (
        <Steps steps={steps} />
      ) : (
        steps.length > 0 && (
          <div class="steps-wrap">
            {hidden > 0 && (
              <button type="button" class="steps" onClick={() => setAll(true)}>
                <Icon name="right" size={14} />
                <span>{`Show ${hidden} earlier ${hidden === 1 ? "step" : "steps"}`}</span>
              </button>
            )}
            <StepList steps={steps.slice(hidden)} notes={notes.slice(hidden)} live />
          </div>
        )
      )}
      {/* With a card waiting, what the agent said shows whole at once, never half typed above the decision. */}
      {waiting ? tail.trim() && <Markdown text={tail} /> : <LiveText key={steps.length} text={tail} />}
      {/* While an approval waits it is the only status. */}
      {!waiting && (
        <div class="work">
          {site ? <SiteIcon site={site} page={page} /> : <span class="dot live" />}
          <span class="work-t">
            <span class="work-s">{site ? `Working on ${site}` : "Working"}</span>
            <span>{duration((now - start.current) / 1000)} so far</span>
          </span>
          {onWatch && (
            <button type="button" class="btn small" title="Show the tab Perch is working in" onClick={onWatch}>
              Watch
            </button>
          )}
        </div>
      )}
    </div>
  );
}
