import { useEffect, useState } from "preact/hooks";
import type { ChatSummary } from "../../api";
import { useAction, useApi } from "../../ui/frame";

const POLL_MS = 2000;
/** An ask that no chat has picked up by now didn't start: this tab's side chat was busy with something else. */
const START_MS = 15_000;

/** The recent chats, polled, so a chat that moved on (or finished) shows a step happened. */
function useRecentChats(): readonly ChatSummary[] {
  const api = useApi();
  const [chats, setChats] = useState<readonly ChatSummary[]>([]);
  useEffect(() => {
    let live = true;
    const poll = async () => {
      // A tour left open in a background tab doesn't keep asking perchd every two seconds.
      if (document.visibilityState === "hidden") return;
      const list = await api.listChats(10).catch(() => null);
      if (live && list) setChats(list);
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    const onShow = () => void poll();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [api]);
  return chats;
}

/**
 * One step's ask: when its button was pressed, the chats already busy then (Build my memory runs
 * for a long while, and may wait on an approval), and once seen, the chat the ask went to.
 */
type Asked = { readonly at: number; readonly busy: ReadonlySet<string>; readonly chatId?: string; readonly ended?: "done" | "failed" | "not-started" };
/** `waiting`: a card in the side chat needs the person's answer. */
export type AskState = "idle" | "working" | "waiting" | "failed" | "not-started" | "done";

/** The chat an ask went to: the first one, not busy when asked, that moved after it. */
function chatFor(chats: readonly ChatSummary[], asked: Asked): ChatSummary | undefined {
  if (asked.chatId) return chats.find((c) => c.id === asked.chatId);
  return chats.find((c) => !asked.busy.has(c.id) && Date.parse(c.updatedAt) >= asked.at);
}

/**
 * The tour's asks. Each goes to this tab's side chat, which takes one at a time, and is followed
 * to its end; `onDone` hears about the ones that finished.
 */
export function useAsks<Id extends string>(onDone: (id: Id) => void) {
  const api = useApi();
  const act = useAction();
  const chats = useRecentChats();
  const [asked, setAsked] = useState<Partial<Record<Id, Asked>>>({});
  const entries = (Object.entries(asked) as [Id, Asked | undefined][]).filter((e): e is [Id, Asked] => e[1] !== undefined);
  const patch = (id: Id, next: Asked) => setAsked((all) => ({ ...all, [id]: next }));

  useEffect(() => {
    for (const [id, a] of entries) {
      if (a.ended) continue;
      const chat = chatFor(chats, a);
      if (!chat) {
        if (!a.chatId && Date.now() - a.at > START_MS) patch(id, { ...a, ended: "not-started" });
        continue;
      }
      if (chat.status !== "idle") {
        if (!a.chatId) patch(id, { ...a, chatId: chat.id });
        continue;
      }
      // A run that errored or was stopped leaves the step open, to try again.
      patch(id, { ...a, chatId: chat.id, ended: chat.failed ? "failed" : "done" });
      if (!chat.failed) onDone(id);
    }
  }, [chats]);

  const stateOf = (id: Id): AskState => {
    const a = asked[id];
    if (!a) return "idle";
    return a.ended ?? (chatFor(chats, a)?.status === "waiting" ? "waiting" : "working");
  };
  const busy = entries.some(([, a]) => !a.ended);
  const ask = async (id: Id, text: string) => {
    if (busy) return;
    patch(id, { at: Date.now(), busy: new Set(chats.filter((c) => c.status !== "idle").map((c) => c.id)) });
    const sent = await act(() => api.submitQuery({ text, mode: "ask", engine: "default" }).then(() => true));
    // Refused before any chat started: the button comes back.
    if (!sent) setAsked((all) => ({ ...all, [id]: undefined }));
  };
  return { stateOf, busy, ask };
}
