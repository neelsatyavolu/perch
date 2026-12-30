import type preact from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useAction, useApi, useLoad } from "../../ui/frame";
import { Check, ChevronDown, Icon } from "../../ui/icons";
import { PerchMark } from "../../ui/PerchMark";
import { Everything } from "./Everything";
import { Keys } from "./Keys";
import { RoutineTry } from "./RoutineTry";
import { useAsks } from "./useAsks";
import "./tour.css";

/**
 * perch://tour, "What Perch can do": right after setup, and any time from Settings or the command
 * bar. Five things to try for real, then a list of everything else. Chats start beside this page in
 * the side chat, and a step ticks itself off when Perch sees it happen.
 */

type StepId = "chat" | "agent" | "approve" | "routine" | "bar";
type AskId = "chat" | "agent" | "approve";
const ORDER: readonly StepId[] = ["chat", "agent", "approve", "routine", "bar"];
const STORE = "perch.tour.done";

const CHAT_TRY = "Read the page I'm on. Which three things on it should I try first, and why? One short line each.";
const taskTry = (url: string) => `Open ${url} and fill in a pizza order for me: my name and phone from what you know about me (leave a field empty if you don't know it), a large pizza with mushrooms and onion, for 7:30pm. Don't place the order, and keep the page open so I can look at it.`;
const orderTry = (url: string) => `Open ${url}, order one small pizza with olives for me, and press Place order. It's Perch's own practice page, so nothing is really bought. Keep the page open so I can look at it.`;

/** What setup started, or couldn't, said once at the top (the page setup was on has closed). */
const MEMORY_NOTES: Readonly<Record<string, string>> = {
  "#memory": "Perch is building your memory in the “Build my memory” tab. Look in any time to answer its questions.",
  "#memory-ready": "Your memory came over from Aside and already covers you well, so Perch didn't build it again.",
  "#memory-failed": "Build my memory couldn't start. You can start it from the Memory page.",
  "#memory-later": "Once you connect an AI, you can build your memory from what came over. Start it from the Memory page.",
};

function loadDone(): ReadonlySet<StepId> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    return new Set(Array.isArray(raw) ? ORDER.filter((s) => raw.includes(s)) : []);
  } catch {
    return new Set();
  }
}

function saveDone(done: ReadonlySet<StepId>): void {
  try {
    localStorage.setItem(STORE, JSON.stringify([...done]));
  } catch {
    // Only a convenience: without storage the ticks start over next time.
  }
}

/**
 * What the AI here can run. Chats need a plan, Claude Code or Codex; routines need a plan or a key
 * connected in Perch. True until known, so nothing flashes. Looks again when the person comes back
 * from connecting one in another tab.
 */
function useAi(): { readonly chats: boolean; readonly routines: boolean } {
  const composer = useLoad((a) => a.getComposer());
  const providers = useLoad((a) => a.listProviders());
  useEffect(() => {
    const again = () => {
      if (document.visibilityState !== "visible") return;
      composer.reload();
      providers.reload();
    };
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, []);
  return {
    chats: composer.data ? composer.data.models.length > 0 : true,
    routines: providers.data ? providers.data.some((p) => p.state === "connected" && p.id !== "claude-code") : true,
  };
}

/** `about` says what it is and always shows; `act` is what to press, once there's an AI to do it. */
type Step = { readonly title: string; readonly about: preact.ComponentChildren; readonly act: preact.ComponentChildren };

export function TourPage() {
  const api = useApi();
  const act = useAction();
  const [note] = useState(() => MEMORY_NOTES[window.location.hash]);
  const [done, setDone] = useState<ReadonlySet<StepId>>(loadDone);
  const latest = useRef(done);
  const [open, setOpen] = useState<StepId | null>(() => ORDER.find((s) => !loadDone().has(s)) ?? null);
  const practice = useLoad((a) => a.getPracticePage());
  const url = practice.data?.url;
  const ai = useAi();
  const lacksAi = (id: StepId) => id !== "bar" && !(id === "routine" ? ai.routines : ai.chats);

  const complete = (id: StepId, advance: boolean) => {
    // Two steps can finish close together (a chat and a routine), so each adds to the latest.
    const next = new Set(latest.current).add(id);
    latest.current = next;
    setDone(next);
    saveDone(next);
    const after = ORDER.find((s) => !next.has(s));
    if (!advance || !after || open !== id) return;
    setOpen(after);
    // The finished step's button goes away with its body; focus moves to the next step.
    requestAnimationFrame(() => document.getElementById(`tr-head-${after}`)?.focus());
  };
  const asks = useAsks<AskId>((id) => {
    // The order steps stay open, to look at the page the agent filled in, and the tour comes back
    // to front in case the person was watching the agent's tab.
    complete(id, id === "chat");
    if (id !== "chat") void api.showThisTab().catch(() => undefined);
  });

  /** The button for a step that asks the side chat, with what it's doing in words. */
  const askButton = (id: AskId, text: string | undefined, label: string) => {
    const state = asks.stateOf(id);
    const showPage = id !== "chat" && state === "done";
    const says = state === "waiting" ? "Perch is asking you something. Answer the card on the right."
      : state === "working" ? "Working on it, on the right."
      : state === "not-started" ? "The side chat was busy. Try again when it's done."
      : state === "failed" ? "That didn't finish. Try again."
      : asks.busy ? "Waiting for the side chat to finish." : "";
    return (
      <div class="tr-actions">
        {showPage && <button type="button" class="btn primary" onClick={() => act(() => api.showAgentTab(url ?? ""))}>See the order</button>}
        <button type="button" class={showPage ? "btn quiet" : "btn primary"} disabled={asks.busy || !text} onClick={() => text && void asks.ask(id, text)}>{state === "done" ? "Do it again" : label}</button>
        <span class="cap" role="status">{says}</span>
      </div>
    );
  };

  const steps: Readonly<Record<StepId, Step>> = {
    chat: {
      title: "Ask about a page",
      about: <>The side chat sits next to any page and can read it. Open it with <Keys keys="⇧⌘." /> or the Ask Perch button at the end of the toolbar.</>,
      act: askButton("chat", CHAT_TRY, "Ask about this page"),
    },
    agent: {
      title: "Hand it a task",
      about: "It clicks, types and fills in forms on real pages, in tabs of its own, so you can carry on. The Agent Tabs button at the end of the tab strip shows them, and you can step in any time.",
      act: askButton("agent", url && taskTry(url), "Have it fill in an order"),
    },
    approve: {
      title: "Say yes or no",
      about: "Before it pays, Perch always stops and shows you what it's about to do. Try it with a practice order: nothing is bought, but the question is the real one.",
      act: askButton("approve", url && orderTry(url), "Have it place an order"),
    },
    routine: {
      title: "Make a routine",
      about: "A routine is a task Perch does on its own, on the days and at the time you set. This one gets you ready for the day.",
      act: <RoutineTry made={done.has("routine")} onMade={() => complete("routine", false)} />,
    },
    bar: {
      title: "Find anything",
      about: <><Keys keys="⌘K" /> searches your tabs, history and bookmarks together, and runs commands. Type a few letters of anything you had open.</>,
      act: (
        <div class="tr-actions">
          <button type="button" class="btn primary" onClick={async () => { if (await act(() => api.openCommandBar().then(() => true))) complete("bar", false); }}>Open the command bar</button>
        </div>
      ),
    },
  };
  const noAi = (
    <div class="tr-actions">
      <button type="button" class="btn primary" onClick={() => act(() => api.openPage("settings", "models", true))}>{ai.chats || ai.routines ? "Connect another AI" : "Connect your AI"}</button>
      <span class="cap">{ai.chats ? "Routines need a plan or key of their own." : ai.routines ? "Chats need a plan, such as Claude or ChatGPT." : "This one needs an AI."}</span>
    </div>
  );

  // Once left, or finished, this page stops opening when Perch starts.
  const leave = async () => {
    await act(() => api.finishTour());
    await act(() => api.openPage("newtab"));
  };
  const all = ORDER.every((s) => done.has(s));
  useEffect(() => {
    if (all) void api.finishTour().catch(() => undefined);
  }, [all]);

  return (
    <main class="tr-page">
      <div class="tr-wrap">
        <header class="tr-top">
          <PerchMark size={32} />
          <div>
            <h1 tabIndex={-1}>What Perch can do</h1>
            <p class="cap" aria-live="polite">{all ? "You've tried all five" : `Five things to try · ${done.size} done`}</p>
          </div>
          <button type="button" class={all ? "btn primary" : "btn"} onClick={leave}>Start browsing</button>
        </header>
        {note && <p class="tr-note" role="status">{note}</p>}
        <ol class="tr-steps">
          {ORDER.map((id, i) => {
            const isOpen = open === id;
            const isDone = done.has(id);
            return (
              <li key={id} class={`tr-step${isOpen ? " open" : ""}${isDone ? " done" : ""}`}>
                <button type="button" class="tr-head" id={`tr-head-${id}`} aria-expanded={isOpen} aria-controls={`tr-${id}`} onClick={() => setOpen(isOpen ? null : id)}>
                  <span class="tr-num" aria-hidden="true">{isDone ? <Icon of={Check} size={14} /> : i + 1}</span>
                  <span class="tr-title">{steps[id].title}</span>
                  {isDone && <span class="sr-only">, done</span>}
                  <Icon of={ChevronDown} size={14} />
                </button>
                {isOpen && (
                  <div class="tr-body" id={`tr-${id}`}>
                    <p>{steps[id].about}</p>
                    {lacksAi(id) ? noAi : steps[id].act}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        <Everything />
      </div>
    </main>
  );
}
