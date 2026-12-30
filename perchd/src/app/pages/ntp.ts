/** The new tab page and Welcome: layout, recent chats, setup suggestions and onboarding. */

import { EFFORTS, fitEffort } from "../effort";
import type { ChatSummary, Composer, NtpSection, OnboardingStep, PermissionMode, Suggestion } from "../../../../ui-pages/src/api";
import { isProviderId } from "../../models/ids";
import { aboveCap, capMode } from "../../policy/policy";
import { managed, policyOf } from "./common";
import type { Chat } from "../protocol";
import * as v from "../validate";
import type { Methods } from "./common";
import type { PagesDeps } from "./deps";

const SECTIONS: readonly NtpSection[] = ["recent", "suggested"];
const MODES: readonly PermissionMode[] = ["ask", "guard", "skip"];
const STEPS: readonly OnboardingStep[] = ["appearance", "models", "import", "memory"];
const MAX_CHATS = 200;
const SHOWN_SUGGESTIONS = 6;

const SETUP: readonly (Suggestion & { readonly needed: (s: Setup) => boolean })[] = [
  {
    id: "setup-import", kind: "setup", title: "Bring in your browser data", detail: "Bookmarks, history and passwords from the browser you used before.",
    icon: "import", action: { type: "open", page: "import" }, needed: (s) => !s.imported,
  },
  {
    id: "setup-memory", kind: "setup", title: "Set up your memory", detail: "Perch drafts what it should know about you, and you check it before anything is saved.",
    icon: "memory", action: { type: "open", page: "memory" }, needed: (s) => s.memoryPages === 0,
  },
  {
    id: "setup-routines", kind: "setup", title: "Make a routine", detail: "A task Perch runs for you on a schedule, like a morning summary of your inbox.",
    icon: "routines", action: { type: "open", page: "routines" }, needed: (s) => s.routines === 0,
  },
];

const TASKS: readonly Suggestion[] = [
  {
    id: "task-unread-mail", kind: "task", title: "Summarize unread mail",
    detail: "Scan your inbox for unread messages, group by urgency, and flag what needs a reply.",
    icon: "mail",
    action: { type: "ask", prompt: "Check my inbox for unread messages, summarize them grouped by what needs a reply versus FYI, and call out any deadlines." },
  },
  {
    id: "task-today-calendar", kind: "task", title: "Brief me on today",
    detail: "Check your calendar for the rest of the day and flag upcoming prep or clashes.",
    icon: "calendar",
    action: { type: "ask", prompt: "Look at my calendar for today and tomorrow, summarize upcoming events, and highlight any conflicts or prep I should do first." },
  },
  {
    id: "task-open-tabs", kind: "task", title: "Triage my open tabs",
    detail: "Group what you have open right now, spot duplicates, and pull out key takeaways.",
    icon: "task",
    action: { type: "ask", prompt: "Review my currently open tabs, group them by topic, point out duplicates or stale tabs I can close, and summarize the important ones." },
  },
  {
    id: "task-week-ahead", kind: "task", title: "Plan the week ahead",
    detail: "Pull upcoming events, deadlines, and open threads into one checklist for the week.",
    icon: "calendar",
    action: { type: "ask", prompt: "Check my calendar and inbox for deadlines and events over the next 7 days, and put together a prioritized checklist for the week." },
  },
  {
    id: "task-draft-replies", kind: "task", title: "Draft pending replies",
    detail: "Find recent messages waiting on you and draft concise responses to review.",
    icon: "mail",
    action: { type: "ask", prompt: "Find recent emails or messages that are waiting on a reply from me, and draft concise replies for me to review before sending." },
  },
  {
    id: "task-compare-tabs", kind: "task", title: "Compare open tabs",
    detail: "Turn the products, docs, or options you are weighing into a side-by-side table.",
    icon: "task",
    action: { type: "ask", prompt: "Compare the products, articles, or options across my open tabs in a concise table with pros, cons, pricing, and a clear recommendation." },
  },
  {
    id: "task-track-orders", kind: "task", title: "Track orders & receipts",
    detail: "Pull recent shipping updates, delivery dates, and receipts from your inbox.",
    icon: "mail",
    action: { type: "ask", prompt: "Search my inbox for recent orders, shipping confirmations, and receipts, and list each item's status and expected delivery date." },
  },
  {
    id: "task-research-brief", kind: "task", title: "Research a topic deeply",
    detail: "Read across primary sources and write a concise, cited brief with key trade-offs.",
    icon: "task",
    action: { type: "ask", prompt: "Ask me what topic to research, then gather primary sources across the web and write a concise, cited brief covering key findings and trade-offs." },
  },
  {
    id: "task-automate-habit", kind: "task", title: "Find tasks to automate",
    detail: "Spot things you check repeatedly and turn them into scheduled Perch routines.",
    icon: "routines",
    action: { type: "ask", prompt: "Look at my recent chats and open tabs, suggest 3 recurring tasks worth automating as scheduled Perch routines, and help me set up the one I pick." },
  },
];

type Setup = { imported: boolean; memoryPages: number | null; routines: number | null };

function summary(deps: PagesDeps, chat: Chat): ChatSummary {
  const s = deps.runs.summary(chat);
  return { id: s.id, title: s.title, snippet: s.preview, updatedAt: s.updatedAt, status: s.status, ...(s.pinned ? { pinned: true } : {}), ...(s.unread ? { unread: true } : {}), ...(s.failed ? { failed: true } : {}) };
}

function layoutPatch(value: unknown) {
  const o = v.object(value, '"patch"');
  v.onlyKeys(o, ["railOpen", "hidden", "recentTab"]);
  return {
    ...(o.railOpen === undefined ? {} : { railOpen: v.bool(o.railOpen, "railOpen") }),
    ...(o.hidden === undefined ? {} : { hidden: [...new Set(v.list(o.hidden, "hidden", SECTIONS.length).map((x) => v.oneOf(x, "hidden", SECTIONS)))] }),
    ...(o.recentTab === undefined ? {} : { recentTab: v.oneOf(o.recentTab, "recentTab", ["chats", "routines"] as const) }),
  };
}

export function ntpPages(deps: PagesDeps): Methods<
  | "getNtpLayout" | "setNtpLayout" | "listChats" | "searchChats" | "listSuggestions" | "dismissSuggestion"
  | "getOnboarding" | "completeOnboardingStep" | "finishOnboarding" | "getComposer" | "setComposer"
> {
  /** The composer under the new tab page's Ask box: the app's models and what the next task starts with. */
  async function composer(): Promise<Composer> {
    const s = await deps.state.get();
    const info = deps.chatInfo?.();
    const models = info?.models ?? [];
    const model = models.some((m) => m.id === s.chatModel) ? s.chatModel! : info?.defaults.model ?? models[0]?.id ?? "";
    const wanted = s.chatEffort ?? info?.defaults.effort ?? "medium";
    return { models, model, effort: fitEffort(models.find((m) => m.id === model)?.efforts, wanted), mode: capMode(s.mode, policyOf(deps)) };
  }
  /** Settings → Models' Default model follows the pick, when it is a model the registry knows. */
  async function noteDefault(model: string) {
    const at = model.indexOf(":");
    const provider = model.slice(0, at);
    if (at <= 0 || !isProviderId(provider)) return;
    await deps.models.registry().then((r) => r.noteUsed({ provider, model: model.slice(at + 1) })).catch(() => undefined);
  }
  async function setup(): Promise<Setup> {
    const { imported } = await deps.state.get();
    const data = await deps.data().catch(() => null);
    return { imported, memoryPages: data ? data.memory.list().length : null, routines: data ? data.routines.list().length : null };
  }

  return {
    getComposer: () => composer(),
    async setComposer([patch]) {
      const o = v.object(patch, '"patch"');
      v.onlyKeys(o, ["model", "effort", "mode"]);
      const models = deps.chatInfo?.().models ?? [];
      const model = o.model === undefined ? undefined : v.oneOf(o.model, "model", models.map((m) => m.id));
      const effort = o.effort === undefined ? undefined : v.oneOf(o.effort, "effort", EFFORTS);
      const mode = o.mode === undefined ? undefined : v.oneOf(o.mode, "mode", MODES);
      if (mode && aboveCap(mode, policyOf(deps))) managed();
      await deps.state.update((s) => ({ ...s, ...(model ? { chatModel: model } : {}), ...(effort ? { chatEffort: effort } : {}), ...(mode ? { mode } : {}) }));
      deps.setDefaults?.({ ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { mode } : {}) });
      if (model) await noteDefault(model);
      return composer();
    },
    async getNtpLayout() {
      return (await deps.state.get()).layout;
    },
    async setNtpLayout([patch]) {
      const clean = layoutPatch(patch);
      return (await deps.state.update((s) => ({ ...s, layout: { ...s.layout, ...clean } }))).layout;
    },
    async listChats([limit]) {
      const n = v.integer(limit, "limit", 0, MAX_CHATS);
      return deps.chats
        .list()
        .map((c) => deps.runs.summary(c))
        .filter((s) => !s.outside || s.status !== "idle")
        .slice(0, n)
        .map((s) => ({
          id: s.id,
          title: s.title,
          snippet: s.preview,
          updatedAt: s.updatedAt,
          status: s.status,
          ...(s.pinned ? { pinned: true } : {}),
          ...(s.unread ? { unread: true } : {}),
          ...(s.failed ? { failed: true } : {}),
        }));
    },
    async searchChats([query]) {
      const q = v.text(query, "text", 500).trim().toLowerCase();
      const all = deps.chats.list();
      const found = q ? all.filter((c) => [c.title, ...c.messages.map((m) => m.text)].some((t) => t.toLowerCase().includes(q))) : all;
      return found.slice(0, MAX_CHATS).map((c) => summary(deps, c));
    },
    async listSuggestions() {
      const s = await setup();
      const { dismissed } = await deps.state.get();
      const setupCards = SETUP.filter((x) => x.needed(s) && !dismissed.includes(x.id))
        .map(({ needed: _, ...card }) => card);
      const taskCards = TASKS.filter((x) => !dismissed.includes(x.id));
      return [...setupCards, ...taskCards].slice(0, SHOWN_SUGGESTIONS);
    },
    async dismissSuggestion([id]) {
      const clean = v.id(id, "id");
      await deps.state.update((s) => (s.dismissed.includes(clean) ? s : { ...s, dismissed: [...s.dismissed, clean].slice(-100) }));
    },
    async getOnboarding() {
      return (await deps.state.get()).onboarding;
    },
    async completeOnboardingStep([step]) {
      const clean = v.oneOf(step, "step", STEPS);
      const next = await deps.state.update((s) => (s.onboarding.done.includes(clean) ? s : { ...s, onboarding: { ...s.onboarding, done: [...s.onboarding.done, clean] } }));
      return next.onboarding;
    },
    async finishOnboarding() {
      return (await deps.state.update((s) => ({ ...s, onboarding: { ...s.onboarding, finished: true } }))).onboarding;
    },
  };
}
