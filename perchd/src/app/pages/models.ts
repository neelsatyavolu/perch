/**
 * Settings → Models over the model registry (src/models/registry.ts). The pages name providers a
 * little differently: "chatgpt" is the registry's "codex", and "local" stands for its three
 * endpoint providers (any OpenAI-compatible server, LM Studio and Ollama). Keys go in through
 * setKey and connectEndpoint; only "Key ending abcd" comes back.
 */

import type { Model, Provider, ProviderId as PageProvider, TaskModel, TaskRole } from "../../../../ui-pages/src/api";
import { PROVIDER_IDS, ROLE_EFFORTS, ROLES, type ProviderId, type RoleChoice } from "../../models/ids";
import { PROVIDERS, ProviderError, secretName } from "../../models/providers";
import type { ModelRegistry, ProviderStatus } from "../../models/registry";
import { AppError } from "../runs";
import * as v from "../validate";
import { allowsModel, allowsProvider, MODEL_NOT_ALLOWED, type Policy } from "../../policy/policy";
import { managed, policyOf, type Methods } from "./common";
import type { PagesDeps } from "./deps";
import { providers } from "@neelsatyavolu/shared-ai-auth";

const ENDPOINTS: readonly ProviderId[] = ["custom", "lmstudio", "ollama"];
const KEY_PROVIDERS = ["anthropic", "openai", "xai", "gemini", "openrouter"] as const;
const PAGE_IDS: readonly PageProvider[] = ["claude", "claude-code", "chatgpt", "grok", "anthropic", "openai", "xai", "gemini", "openrouter", "local"];
const SIGN_IN_POLL_MS = 1000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** Where Claude's sign-in lands, with `code` and `state` in the address. */
const CLAUDE_CALLBACK = providers.claude.redirectUri;

export function isClaudeCallback(address: string): boolean {
  if (!address.startsWith(`${CLAUDE_CALLBACK}?`)) return false;
  const q = new URL(address).searchParams;
  return Boolean(q.get("code") && q.get("state"));
}

/** The `code#state` Claude's page would show, from its address. */
export function claudeCode(address: string): string {
  const q = new URL(address).searchParams;
  return `${q.get("code")}#${q.get("state")}`;
}

const DETAIL: Record<PageProvider, string> = {
  claude: "Your Claude Pro or Max plan, through your claude.ai account. No API credits.",
  "claude-code": "Runs the Claude Code app on this Mac, on whatever account it's signed in to.",
  chatgpt: "Your ChatGPT plan, through your OpenAI account. No API credits.",
  grok: "Your Grok plan, through your xAI account. No API credits.",
  anthropic: "An API key from the Claude Console. Billed per use, separately from a Claude plan.",
  openai: "An API key from the OpenAI platform. Billed per use, separately from ChatGPT.",
  xai: "An API key from xAI. Billed per use, separately from a Grok plan.",
  gemini: "A Google Gemini API key. Billed per use.",
  openrouter: "Paste an OpenRouter API key.",
  local: "LM Studio, Ollama, or any OpenAI-compatible server.",
};
const NAMES: Record<PageProvider, string> = {
  claude: "Claude", "claude-code": "Claude Code", chatgpt: "ChatGPT", grok: "Grok", anthropic: "Claude API", openai: "OpenAI API",
  xai: "xAI API", gemini: "Google Gemini API", openrouter: "OpenRouter", local: "Local or custom endpoint",
};

const toPage = (id: ProviderId): PageProvider => (id === "codex" ? "chatgpt" : ENDPOINTS.includes(id) ? "local" : (id as PageProvider));
const fromPage = (id: PageProvider): ProviderId => (id === "chatgpt" ? "codex" : id === "local" ? "custom" : id);
const modelId = (provider: ProviderId, model: string) => `${provider}:${model}`;

function parseModelId(value: string): { provider: ProviderId; model: string } {
  const at = value.indexOf(":");
  const provider = value.slice(0, at) as ProviderId;
  if (at <= 0 || !PROVIDER_IDS.includes(provider) || !value.slice(at + 1)) throw new AppError("That model isn't available");
  return { provider, model: value.slice(at + 1) };
}

/** Errors the registry raises are written for the person; anything else is not. */
async function registryCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ProviderError) throw new AppError(error.message);
    throw error;
  }
}

/**
 * Whether the company allows a registry provider (spec 12.2): AllowedModelProviders, and with
 * ModelEndpoints set, personal sign-in (the subscription providers) is replaced by the company's.
 */
export function providerAllowed(id: ProviderId, policy: Policy): boolean {
  if (!allowsProvider(id, policy)) return false;
  return !(policy.ModelEndpoints && PROVIDERS[id].kind === "subscription");
}

const pageAllowed = (page: PageProvider, policy: Policy): boolean => (page === "local" ? ENDPOINTS : [fromPage(page)]).some((id) => providerAllowed(id, policy));

export function modelsPages(deps: PagesDeps): Methods<"listProviders" | "signIn" | "finishSignIn" | "signOut" | "connectProvider" | "listModels" | "getTaskModels" | "setTaskModel"> {
  const registry = () => deps.models.registry();
  const requireProvider = (page: PageProvider) => {
    if (!pageAllowed(page, policyOf(deps))) managed("Your organization doesn't allow this provider.");
  };

  async function keyHint(id: ProviderId): Promise<string | undefined> {
    const key = await deps.models.keychain.get(secretName(id)).catch(() => null);
    return key ? `Key ending ${key.slice(-4)}` : undefined;
  }

  async function view(page: PageProvider, all: readonly ProviderStatus[]): Promise<Provider> {
    const base = { id: page, name: NAMES[page], detail: DETAIL[page] };
    if (page === "local") {
      const on = all.find((s) => ENDPOINTS.includes(s.id) && s.connected);
      const kind = "local" as const;
      if (!on) return { ...base, kind, state: "signed-out" };
      const host = on.baseUrl && URL.canParse(on.baseUrl) ? new URL(on.baseUrl).host : PROVIDERS[on.id].label;
      return { ...base, kind, state: "connected", account: host };
    }
    const s = all.find((x) => x.id === fromPage(page))!;
    const kind = s.kind === "subscription" ? ("subscription" as const) : ("api-key" as const);
    if (s.state === "not-installed") return { ...base, kind, state: "not-installed", message: "Install Claude Code and sign in to it once in Terminal." };
    if (s.state === "expired") return { ...base, kind, state: "error", message: `Your ${NAMES[page]} sign-in expired. Sign in again.` };
    if (!s.connected) return { ...base, kind, state: "signed-out" };
    const account = s.connect === "key" ? await keyHint(s.id) : undefined;
    return { ...base, kind, state: "connected", ...(account ? { account } : {}) };
  }

  async function provider(page: PageProvider): Promise<Provider> {
    return view(page, await (await registry()).listProviders());
  }

  /** The provider as it is after a change, once the chats' models have caught up. */
  async function changed(page: PageProvider): Promise<Provider> {
    await deps.models.changed?.();
    return provider(page);
  }

  async function waitForSignIn(r: ModelRegistry, id: ProviderId): Promise<void> {
    const until = Date.now() + (deps.models.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS);
    while (Date.now() < until) {
      if ((await r.listProviders()).find((s) => s.id === id)?.connected) return;
      await Bun.sleep(SIGN_IN_POLL_MS);
    }
    throw new AppError(`The ${PROVIDERS[id].label} sign-in didn't finish. Try again, and finish signing in on the page that opens.`, 408);
  }

  /** The Default model is also what new chats start with, when it is one of the chat models. */
  async function followDefault(id: string) {
    if (!deps.chatInfo?.().models.some((m) => m.id === id)) return;
    await deps.state.update((s) => ({ ...s, chatModel: id }));
    deps.setDefaults?.({ model: id });
  }

  async function connected(): Promise<ProviderId[]> {
    return (await (await registry()).listProviders()).filter((s) => s.connected).map((s) => s.id);
  }

  async function currentChoice(role: TaskRole): Promise<RoleChoice | null> {
    const resolved = (await (await registry()).getRoles())[role];
    return resolved ? { provider: resolved.provider, model: resolved.model, ...(resolved.effort ? { effort: resolved.effort } : {}), ...(resolved.fast !== undefined ? { fast: resolved.fast } : {}) } : null;
  }

  /** The six roles as resolved now; a role without an effort of its own shows "medium". */
  async function taskModels(): Promise<TaskModel[]> {
    const roles = await (await registry()).getRoles();
    return ROLES.map((role): TaskModel => {
      const r = roles[role];
      return { role, modelId: r ? modelId(r.provider, r.model) : null, effort: r?.effort ?? "medium", fast: r?.fast ?? false };
    });
  }

  return {
    async listProviders() {
      const all = await (await registry()).listProviders();
      const policy = policyOf(deps);
      return Promise.all(PAGE_IDS.filter((id) => pageAllowed(id, policy)).map((id) => view(id, all)));
    },
    async signIn([raw]) {
      const page = v.oneOf(raw, "id", PAGE_IDS);
      requireProvider(page);
      const id = fromPage(page);
      const r = await registry();
      if (id === "claude-code") await registryCall(() => r.connectClaudeCode());
      else if (id === "claude") {
        // Claude's page shows a code instead of calling back. Perch opened that page in its own tab,
        // so it reads the code off the tab's address and closes it; only without that (an older
        // browser) does the person paste the code into finishSignIn.
        const { url } = await registryCall(() => r.startSignIn(id));
        if (!deps.models.openAndWatch) {
          await deps.models.openUrl(url);
          return { ...(await provider(page)), awaitingCode: true };
        }
        const address = await deps.models.openAndWatch(url, isClaudeCallback, deps.models.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS);
        if (!address) throw new AppError("The Claude sign-in didn't finish. Try again, and approve Perch on the page that opens.", 408);
        await registryCall(() => r.finishSignIn(id, claudeCode(address)));
      } else if (id === "codex" || id === "grok") {
        const { url } = await registryCall(() => r.startSignIn(id));
        // Their pages call Perch back on this Mac; the window closes itself once they have.
        const callback = providers[id].redirectUri;
        if (deps.models.openAndWatch) void deps.models.openAndWatch(url, (address) => address.startsWith(callback), deps.models.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS);
        else await deps.models.openUrl(url);
        await waitForSignIn(r, id);
      } else throw new AppError(`${NAMES[page]} connects with a key or an endpoint`);
      return changed(page);
    },
    async finishSignIn([raw, code]) {
      const page = v.oneOf(raw, "id", PAGE_IDS);
      requireProvider(page);
      const id = fromPage(page);
      if (id !== "claude" && id !== "grok" && id !== "codex") throw new AppError(`${NAMES[page]} doesn't sign in with a code`);
      const r = await registry();
      await registryCall(() => r.finishSignIn(id, v.text(code, "code", 4096)));
      return changed(page);
    },
    async signOut([raw]) {
      const page = v.oneOf(raw, "id", PAGE_IDS);
      const r = await registry();
      const ids = page === "local" ? ENDPOINTS : [fromPage(page)];
      for (const id of ids) await registryCall(() => r.signOut(id));
      return changed(page);
    },
    async connectProvider([input]) {
      const o = v.object(input, '"input"');
      const r = await registry();
      if (o.kind === "api-key") {
        v.onlyKeys(o, ["kind", "provider", "key"]);
        const page = v.oneOf(o.provider, "provider", KEY_PROVIDERS);
        requireProvider(page);
        await registryCall(() => r.setKey(page, v.text(o.key, "key", 1000)));
        return changed(page);
      }
      if (o.kind !== "endpoint") throw new AppError('"kind" must be one of api-key, endpoint');
      v.onlyKeys(o, ["kind", "name", "baseUrl", "key"]);
      if (!v.text(o.name, "name", 60).trim()) throw new AppError("Give it a name");
      if (!providerAllowed("custom", policyOf(deps))) managed("Your organization doesn't allow this provider.");
      const baseUrl = v.text(o.baseUrl, "baseUrl", 2000).trim();
      const key = v.optionalText(o.key, "key", 1000);
      await registryCall(() => r.connectEndpoint("custom", { baseUrl, key: key?.trim() ? key : null }));
      return changed("local");
    },
    async listModels() {
      const r = await registry();
      const policy = policyOf(deps);
      const lists = await Promise.all(
        (await connected()).filter((id) => providerAllowed(id, policy)).map(async (id) =>
          (await r.listModels(id).catch(() => [])).filter((m) => allowsModel(id, m.id, policy)).map((m): Model => ({
            id: modelId(id, m.id), label: m.label, provider: toPage(id), vision: m.vision, imageGeneration: m.imageOutput,
          }))),
      );
      return lists.flat();
    },
    getTaskModels: () => taskModels(),
    async setTaskModel([rawRole, rawPatch]) {
      const role = v.oneOf(rawRole, "role", ROLES);
      const o = v.object(rawPatch, '"patch"');
      v.onlyKeys(o, ["modelId", "effort", "fast"]);
      const effort = o.effort === undefined ? undefined : v.oneOf(o.effort, "effort", ROLE_EFFORTS);
      const fast = o.fast === undefined ? undefined : v.bool(o.fast, "fast");
      const r = await registry();
      if (o.modelId === null) await registryCall(() => r.setRole(role, null));
      else {
        const picked = o.modelId === undefined ? await currentChoice(role) : parseModelId(v.text(o.modelId, "modelId", 300));
        if (!picked) throw new AppError("Pick a model for this task first");
        const policy = policyOf(deps);
        if (!providerAllowed(picked.provider, policy) || !allowsModel(picked.provider, picked.model, policy)) managed(MODEL_NOT_ALLOWED);
        const current = await currentChoice(role);
        const kept = current && current.provider === picked.provider && current.model === picked.model ? current : null;
        const e = effort ?? kept?.effort;
        const f = fast ?? kept?.fast;
        const choice: RoleChoice = { provider: picked.provider, model: picked.model, ...(e ? { effort: e } : {}), ...(f !== undefined ? { fast: f } : {}) };
        await registryCall(() => r.setRole(role, choice));
        if (role === "default") await followDefault(modelId(choice.provider, choice.model));
      }
      return (await taskModels()).find((t) => t.role === role)!;
    },
  };
}
