/**
 * The chat list beside the full-page chat: New chat and search, then chats that need the user,
 * pinned ones and the rest, each with its last message under its title. A row ends with when it
 * last changed, or a word for its state (Working, Needs you, Failed or New). Settings is at the foot.
 */

import { useState } from "preact/hooks";
import type { ChatSummary } from "../api/types";
import { Icon } from "./icon";

const STATUS_WORDS = { idle: "", running: "Running", waiting: "Needs your approval" } as const;
const ROW_WORDS = { idle: "", running: "Working", waiting: "Needs you" } as const;

type Props = {
  chats: ChatSummary[];
  selected: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** Opens Perch's settings; the row is left out without it. */
  onSettings?: () => void;
  now?: number;
};

/** When, short enough for a row's end: "now", "5m", "3h", "2d", then the date. */
export function shortAgo(iso: string, now: number): string {
  const d = new Date(iso);
  const s = Math.max(0, (now - d.getTime()) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

/** What a row says in place of its time when something is going on; "" for a quiet chat. */
export function stateWord(c: ChatSummary): string {
  return c.status !== "idle" ? ROW_WORDS[c.status] : c.failed ? "Failed" : c.unread ? "New" : "";
}

/** Pinned chats first, each group newest first; `query` keeps chats whose title or last message has it. */
export function orderChats(chats: readonly ChatSummary[], query = ""): ChatSummary[] {
  const q = query.trim().toLowerCase();
  const shown = q ? chats.filter((c) => c.title.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q)) : [...chats];
  return shown.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt));
}

/** The list's groups in order: what waits for the user, then pinned chats, then the rest. */
export function chatGroups(chats: readonly ChatSummary[]): { name: string; chats: ChatSummary[] }[] {
  const waiting = chats.filter((c) => c.status === "waiting");
  const rest = chats.filter((c) => c.status !== "waiting");
  const pinned = rest.filter((c) => c.pinned);
  const others = rest.filter((c) => !c.pinned);
  return [
    { name: "Needs you", chats: waiting },
    { name: "Pinned", chats: pinned },
    { name: waiting.length || pinned.length ? "Earlier" : "Chats", chats: others },
  ].filter((g) => g.chats.length > 0);
}

export function ChatList({ chats, selected, onSelect, onNew, onSettings, now = Date.now() }: Props) {
  const [query, setQuery] = useState("");
  const [showExternal, setShowExternal] = useState(false);
  const ordered = orderChats(chats, query);
  const searching = query.trim().length > 0;
  const primary = searching ? ordered : ordered.filter((c) => !c.outside || c.status !== "idle" || c.id === selected);
  const external = searching ? [] : ordered.filter((c) => c.outside && c.status === "idle" && c.id !== selected);

  const renderRow = (c: ChatSummary) => {
    // Under the "Needs you" heading the word would only repeat it.
    const word = c.status === "waiting" && !searching ? "" : stateWord(c);
    return (
      <button
        type="button"
        key={c.id}
        class={c.id === selected ? "row chat sel" : "row chat"}
        aria-current={c.id === selected ? "page" : undefined}
        aria-label={[c.title, c.pinned && "Pinned", STATUS_WORDS[c.status], c.unread && "New reply", c.failed && "Failed"].filter(Boolean).join(", ")}
        title={c.title}
        onClick={() => onSelect(c.id)}
      >
        <span class="row-t">{c.title}</span>
        <span class={`row-s${word === "Failed" ? " err" : ""}`} aria-hidden="true">
          {word || shortAgo(c.updatedAt, now)}
        </span>
        {c.preview && (
          <span class="row-p" aria-hidden="true">
            {c.preview}
          </span>
        )}
      </button>
    );
  };

  return (
    <nav class="chats" aria-label="Chats">
      <button type="button" class="btn new-chat" onClick={onNew}>
        <Icon name="pen" />
        New chat
      </button>
      <label class="chats-search">
        <Icon name="search" />
        <input type="search" placeholder="Search chats" aria-label="Search chats" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
      </label>
      <div class="chats-list">
        {primary.length === 0 && external.length === 0 && <p class="empty-note">{searching ? "No chats match" : "No chats yet"}</p>}
        {searching
          ? primary.map(renderRow)
          : chatGroups(primary).map((g) => (
              <section key={g.name} aria-label={g.name}>
                <h2>{g.name}</h2>
                {g.chats.map(renderRow)}
              </section>
            ))}
        {external.length > 0 && (
          <section aria-label="Other agents">
            <button type="button" class="row chats-ext" aria-expanded={showExternal} onClick={() => setShowExternal((v) => !v)}>
              <Icon name="right" />
              <span class="row-t">Other agents</span>
              <span class="row-s">{external.length}</span>
            </button>
            {showExternal && <div class="chats-ext-list">{external.map(renderRow)}</div>}
          </section>
        )}
      </div>
      {onSettings && (
        <button type="button" class="row act" onClick={onSettings}>
          <Icon name="settings" />
          Settings
        </button>
      )}
    </nav>
  );
}
