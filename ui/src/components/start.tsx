/**
 * A chat with nothing in it yet: a few tasks to start with one click, then the user's latest
 * chats. The tasks fit the kind of page that is open; each is sent as the message it reads as.
 */

import type { ChatSummary, TabInfo } from "../api/types";
import { shortAgo, stateWord } from "./chat-list";
import { Icon } from "./icon";
import { webHost } from "./site";

export type Starter = { title: string; sub: string };

const PAGE: Starter[] = [
  { title: "Summarize this page", sub: "The main points, in a few lines" },
  { title: "List what needs doing on this page", sub: "Dates, deadlines and next steps" },
  { title: "Explain this page in plain words", sub: "What it says and why it matters" },
];
const MAIL: Starter[] = [
  { title: "Summarize my unread mail", sub: "Who wrote, and what they need" },
  { title: "Find mail that needs a reply", sub: "Newest first" },
  { title: "Draft a reply to the open email", sub: "It stays a draft until you send it" },
];
const VIDEO: Starter[] = [
  { title: "Summarize this video", sub: "From its transcript, when it has one" },
  { title: "List the key moments in this video", sub: "With their times" },
];
const ANYWHERE: Starter[] = [
  { title: "Summarize my unread mail", sub: "Who wrote, and what they need" },
  { title: "List my subscriptions", sub: "From the receipts in your mail" },
  { title: "What’s on my calendar this week?", sub: "Meetings and free time" },
];

const MAIL_HOST = /^(mail\.google|outlook\.(live|office|office365)|mail\.yahoo|mail\.proton|app\.fastmail|mail\.zoho)\./;

export function starters(tab: TabInfo | null): Starter[] {
  const site = webHost(tab?.url);
  if (!site) return ANYWHERE;
  if (MAIL_HOST.test(`${site}.`)) return MAIL;
  if (/^((m\.)?youtube\.com|vimeo\.com)$/.test(site) && new URL(tab!.url).pathname.length > 1) return VIDEO;
  return PAGE;
}

const RECENT = 4;

type StartProps = {
  tab: TabInfo | null;
  /** False when the user took the page out of their messages: no task is about it then. */
  usesPage?: boolean;
  /** Something is typed already: a task would send in its place, so the tasks wait. */
  drafting?: boolean;
  onStart: (text: string) => void;
  /** Other chats to go back to; left out where a chat list is already beside this. */
  chats?: readonly ChatSummary[];
  onOpen?: (chatId: string) => void;
  /** Nothing is signed in, so nothing can start yet. */
  noModel?: boolean;
  onOpenSettings?: () => void;
  now?: number;
};

export function Start({ tab, usesPage = true, drafting = false, onStart, chats = [], onOpen, noModel = false, onOpenSettings, now = Date.now() }: StartProps) {
  const page = usesPage ? tab : null;
  const onPage = webHost(page?.url) !== "";
  const recent = tab?.incognito ? [] : chats.filter((c) => !c.outside || c.status !== "idle").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, RECENT);
  return (
    <div class="start-page">
      {tab?.incognito && <p class="note">This is a private window. The chat isn’t saved, and Perch forgets it when the window closes.</p>}
      {noModel ? (
        <section>
          <h2>Before you start</h2>
          <div class="start-card">
            <p>Perch needs a model to work with. Use a plan you already have, an API key, or a model on this Mac.</p>
            {onOpenSettings && (
              <button type="button" class="btn primary" onClick={onOpenSettings}>
                Connect a model
              </button>
            )}
          </div>
        </section>
      ) : (
        <section>
          <h2>{onPage ? "For this page" : "Try asking"}</h2>
          {starters(page).map((s) => (
            <button type="button" key={s.title} class="starter" disabled={drafting} title={drafting ? "Send or clear your message first" : undefined} onClick={() => onStart(s.title)}>
              <span>
                {s.title}
                <span class="starter-sub">{s.sub}</span>
              </span>
              <Icon name="right" />
            </button>
          ))}
        </section>
      )}
      {recent.length > 0 && onOpen && (
        <section>
          <h2>Recent chats</h2>
          {recent.map((c) => (
            <button type="button" key={c.id} class="row recent" onClick={() => onOpen(c.id)}>
              <span class="row-t">{c.title}</span>
              <span class="row-s">{stateWord(c) || shortAgo(c.updatedAt, now)}</span>
            </button>
          ))}
        </section>
      )}
    </div>
  );
}
