/**
 * The approval sheet (spec 7.4, DESIGN.md): it takes the composer's place while a step waits. Who
 * it goes to comes first, then exactly what goes out, then the answer; the confirm button names
 * the action. Only the button's text turns danger for payments and deletions.
 */

import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ApprovalCard as Card } from "../api/types";
import { SiteIcon } from "./site";

const KIND_WORDS: Record<Card["kind"], string> = {
  change: "Changes the page",
  risky: "May send, post or delete",
  payment: "Payment or password, always asks",
};

export type Login = { username: string; password: string };
/** The user's answer: `always` stops asking on the site, `text` is the card's text as they changed it. */
export type Decide = (approved: boolean, login?: Login, always?: true, text?: string) => Promise<void> | void;

const NAMED = /^(send|post|pay|buy|purchase|delete|remove|publish|submit|book|upload|share|reply|order|sign in)\b/i;

/** The other answer, in the action's own word: "Don't send" beside "Send message". */
export function declineLabel(confirm: string): string {
  const verb = confirm.match(NAMED)?.[1];
  return verb ? `Don’t ${verb.toLowerCase()}` : "Don’t allow";
}

/** Text changed on cards not answered yet, by approval: it is still there after a look at another chat or tab. */
const edits = new Map<string, string>();

export function ApprovalCard({ card, onDecide }: { card: Card; onDecide: Decide }) {
  const [busy, setBusy] = useState(false);
  const [always, setAlways] = useState(false);
  const [text, setText] = useState(edits.get(card.id) ?? card.body ?? "");
  const field = useRef<HTMLTextAreaElement>(null);
  // A sign-in card with nothing saved asks for the login here. It stays in this card only, goes
  // with the answer to fill the page, and is cleared at once; the agent never sees it.
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  // The text box is as tall as its text, up to the height at which the sheet's own scroll takes over.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  const decide = async (approved: boolean) => {
    if (busy) return;
    setBusy(true);
    const login = approved && card.login ? { username, password } : undefined;
    const changed = approved && card.editable && text !== card.body ? text : undefined;
    setPassword("");
    try {
      await onDecide(approved, login, approved && always ? true : undefined, changed);
    } finally {
      setBusy(false);
    }
  };
  const incomplete = (card.login !== undefined && !password) || (card.editable === true && !text.trim() && Boolean(card.body?.trim()));
  return (
    <section class="approve" aria-label="Approval needed" data-kind={card.kind} tabIndex={-1}>
      <header>
        {card.site && <SiteIcon site={card.site} />}
        <div class="ah">{card.title}</div>
        {/* A new agent asking to connect is about no page, so it has no site or kind of step to name. */}
        {card.site && (
          <div class="meta">
            <span class="mono">{card.site}</span> · {KIND_WORDS[card.kind]}
          </div>
        )}
      </header>
      {(card.fields?.length || card.body !== undefined || card.login) && (
        <div class="what">
          {card.fields?.length ? (
            <dl class="fields">
              {card.fields.map((f, i) => (
                <div key={i}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {card.editable ? (
            <textarea ref={field} class="body" rows={1} aria-label="Text to send, you can change it" disabled={busy} value={text} onInput={(e) => { edits.set(card.id, e.currentTarget.value); setText(e.currentTarget.value); }} />
          ) : (
            card.body !== undefined && <blockquote class="body">{card.body || "(nothing)"}</blockquote>
          )}
          {card.login && (
            <form class="login" onSubmit={(e) => { e.preventDefault(); if (password) void decide(true); }}>
              <label>
                <span>Username or email</span>
                <input type="text" autocomplete="username" spellcheck={false} value={username} onInput={(e) => setUsername(e.currentTarget.value)} />
              </label>
              <label>
                <span>Password</span>
                <input type="password" autocomplete="current-password" value={password} onInput={(e) => setPassword(e.currentTarget.value)} />
              </label>
              <p class="note">Nothing is saved for {card.site}. Perch types this into the page; the agent never sees it.</p>
            </form>
          )}
        </div>
      )}
      <div class="act">
        <button type="button" class={card.danger ? "btn primary danger" : "btn primary"} disabled={busy || incomplete} onClick={() => void decide(true)}>
          {card.confirm}
        </button>
        <button type="button" class="btn" disabled={busy} onClick={() => void decide(false)}>
          {declineLabel(card.confirm)}
        </button>
      </div>
      {card.alwaysSite && (
        <label class="always" title="Payments and password changes still ask. Change it in Settings, Permissions.">
          <input type="checkbox" checked={always} disabled={busy} onChange={(e) => setAlways(e.currentTarget.checked)} />
          <span>Don’t ask again on {card.alwaysSite}</span>
        </label>
      )}
    </section>
  );
}
