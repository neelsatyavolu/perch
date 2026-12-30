/**
 * Approvals for outside agents inside Perch (plan 3b task 11). A client without its own prompt
 * (Codex has no MCP elicitation) used to get every risky action declined. Inside Perch the card
 * goes to a chat named after the agent's session ("Codex · perch") instead, the browser brings
 * that chat forward, and the agent's tabs show the waiting dot until the user answers.
 *
 * A client's first connection asks the same way: "Allow Codex to use Perch in Guard mode".
 */

import type { ApprovalRequest } from "../agent/session";
import type { PerchDomainApi } from "../browser/perch-domain";
import { describeApproval } from "./approval-card";
import { provisionalTitle } from "./chat-title";
import type { ChatStore } from "./chats";
import type { ApprovalCard, ChatSettings } from "./protocol";
import type { RunManager } from "./runs";

export type OutsideDeps = {
  chats: ChatStore;
  runs: RunManager;
  defaults: () => ChatSettings;
  perch: Pick<PerchDomainApi, "revealChat">;
};

const MAX_ASKS = 6;

type CardText = Omit<ApprovalCard, "id" | "chatId" | "runId">;

export class OutsideApprovals {
  /** Chat ids by session label, and the tabs each chat's session works in. */
  private readonly chatOf = new Map<string, string>();
  private readonly tabsOf = new Map<string, () => string[]>();
  /** The prompt each chat's agent is working on, and the title it gave the chat. */
  private readonly promptOf = new Map<string, string>();
  private readonly titleOf = new Map<string, string>();
  /** Each session's last few prompts, oldest first, for Guard's second look: two agents with the same label never share what they were allowed. */
  private readonly asksOf = new Map<string, readonly string[]>();

  constructor(private readonly deps: OutsideDeps) {}

  /** An outside session's action that needs the user. `tabs` are the session's tabs, for the dot. */
  async approve(label: string, request: ApprovalRequest, tabs: () => string[] = () => [], signal?: AbortSignal, session = label): Promise<boolean> {
    if (await this.review(label, request, tabs, signal, session)) return true;
    if (signal?.aborted) return false;
    // Only a chat's own run can take back changed text (RunManager.decide).
    const { id: _, chatId: __, runId: ___, editable: ____, ...card } = describeApproval(request, { id: "", chatId: "", runId: "" });
    return this.ask(label, card, tabs, signal);
  }

  /** Guard's second look, judged by the prompts the agent's user gave it. True when the step may go ahead, which its chat then lists. */
  async review(label: string, request: ApprovalRequest, tabs: () => string[] = () => [], signal?: AbortSignal, session = label): Promise<boolean> {
    if (!request.guardOnly) return false;
    const step = await this.deps.runs.look({ asks: this.asksOf.get(session) ?? [] }, request, signal ?? new AbortController().signal);
    if (step === null) return false;
    await this.observe(label, tabs, { label: step });
    return true;
  }

  /** A client's first connection. Declining leaves it unregistered; it can ask again next time. */
  allowClient(name: string, signal?: AbortSignal): Promise<boolean> {
    return this.ask(`New agent · ${name}`, {
      title: `Allow ${name} to use Perch in Guard mode`,
      site: "",
      kind: "change",
      body: `${name} asked to use this browser. It can open tabs, read pages and act in them. In Guard mode Perch asks you before it pays for anything, and before it sends or deletes something you didn’t ask for. You can change this in Settings, Permissions.`,
      confirm: `Allow ${name}`,
      danger: false,
    }, () => [], signal);
  }

  /**
   * A step an outside session took: it shows in the session's chat (made on its first step, named
   * after the session), so clicking one of its agent tabs opens a chat with what it has done.
   * `prompt` is what the agent's user asked it (src/cli/agent-prompt.ts): it heads the list of
   * steps as the user's message, and a new one starts a new list and retitles the chat.
   */
  async observe(label: string, tabs: () => string[], step: { label: string; detail?: string }, prompt?: string, session = label): Promise<void> {
    const asked = this.asksOf.get(session) ?? [];
    if (prompt && prompt !== asked.at(-1)) this.asksOf.set(session, [...asked, prompt].slice(-MAX_ASKS));
    const chatId = await this.chatFor(label);
    this.tabsOf.set(chatId, tabs);
    if (prompt && prompt !== this.promptOf.get(chatId)) {
      this.promptOf.set(chatId, prompt);
      void this.retitle(chatId, label, prompt);
    }
    this.deps.runs.observeStep(chatId, this.promptOf.get(chatId) ?? `${label} is working in Perch`, step);
  }

  /** The tabs a chat's outside session works in (TaskStatusReporter's targets). */
  targets(chatId: string): string[] {
    return this.tabsOf.get(chatId)?.() ?? [];
  }

  /** "Codex · perch: Find flights to Tokyo", unless the user renamed the chat. Queued before the step, so the step's update carries it. */
  private retitle(chatId: string, label: string, prompt: string): Promise<unknown> {
    const ours = new Set([label, this.titleOf.get(chatId)]);
    const title = `${label}: ${provisionalTitle(prompt)}`;
    this.titleOf.set(chatId, title);
    return this.deps.chats.update(chatId, (c) => (ours.has(c.title) ? { ...c, title } : c)).catch(() => undefined);
  }

  private async ask(label: string, card: CardText, tabs: () => string[], signal?: AbortSignal): Promise<boolean> {
    const chatId = await this.chatFor(label);
    this.tabsOf.set(chatId, tabs);
    const answer = this.deps.runs.hold(chatId, card, signal);
    await this.deps.perch.revealChat({ chatId, mode: "full" }).catch(() => null);
    return answer;
  }

  private async chatFor(label: string): Promise<string> {
    const known = this.chatOf.get(label);
    if (known && this.deps.chats.get(known)) return known;
    const chat = await this.deps.chats.create({ title: label, settings: this.deps.defaults(), outside: true });
    this.chatOf.set(label, chat.id);
    return chat.id;
  }
}
