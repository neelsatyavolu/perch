/**
 * Chat models Perch calls with the user's own API key or on a local server, next to the plans and
 * CLIs in sidebar-runner.ts. They run in Perch's own loop, so only models that take tools are offered.
 */

import type { ModelInfo as RegistryModel } from "../models/catalog";
import type { ProviderId } from "../models/ids";
import { PROVIDERS } from "../models/providers";
import type { ModelRegistry } from "../models/registry";
import { isLoopback } from "../models/local-details";
import { isEffort } from "./effort";
import type { Effort, ModelInfo } from "./protocol";

/** What the picker calls each one: a key is billed apart from the plan of the same maker. */
const NAMES: Partial<Record<ProviderId, string>> = {
  anthropic: "Claude API", openai: "OpenAI API", xai: "xAI API", gemini: "Google Gemini API", openrouter: "OpenRouter", lmstudio: "LM Studio", ollama: "Ollama",
};
export const DIRECT_PROVIDERS: readonly ProviderId[] = ["anthropic", "openai", "xai", "gemini", "openrouter", "custom", "lmstudio", "ollama"];

/** Whether a chat model runs on a key or a local server rather than on a plan. */
export const isDirect = (modelId: string): boolean => DIRECT_PROVIDERS.some((p) => modelId.startsWith(`${p}:`));

function directName(id: ProviderId, baseUrl: string | undefined): string {
  if (id !== "custom") return NAMES[id] ?? PROVIDERS[id].label;
  if (!baseUrl || isLoopback(baseUrl)) return "On this Mac";
  return new URL(baseUrl).host;
}

/** A dated copy of a model that is listed without its date too: "gpt-6.1-sol-2026-08-07". */
const DATED = /-(\d{4}-\d{2}-\d{2}|\d{8})$/;

/** One provider's models for the chat picker: the ones Perch would pick itself first, then as listed. */
export function directChatModels(id: ProviderId, listed: readonly RegistryModel[], baseUrl?: string): ModelInfo[] {
  const ids = new Set(listed.map((m) => m.id));
  const usable = listed.filter((m) => m.tools && !m.imageOutput && !(DATED.test(m.id) && ids.has(m.id.replace(DATED, ""))));
  const { default: first, standard, fast } = PROVIDERS[id].defaults;
  const preset = [...new Set([first, standard, fast])].flatMap((want) => usable.filter((m) => m.id === want));
  return [...preset, ...usable.filter((m) => !preset.includes(m))].map((m) => ({
    id: `${id}:${m.id}`, label: m.label, provider: directName(id, baseUrl), efforts: m.efforts.filter((e) => isEffort(e)) as Effort[],
  }));
}

/**
 * The connected keys' and servers' chat models. A server that can't be reached just now keeps the
 * models it had, so a chat on one says the server is off rather than losing its model.
 */
export function directModelSource(registry: () => Promise<Pick<ModelRegistry, "listProviders" | "listModels">>): () => Promise<ModelInfo[]> {
  let last = new Map<ProviderId, ModelInfo[]>();
  return async () => {
    const r = await registry();
    const on = (await r.listProviders()).filter((p) => p.connected && DIRECT_PROVIDERS.includes(p.id));
    const lists = await Promise.all(on.map(async (p) => [p.id, await r.listModels(p.id).then((m) => directChatModels(p.id, m, p.baseUrl), () => last.get(p.id) ?? [])] as const));
    last = new Map(lists);
    return DIRECT_PROVIDERS.flatMap((id) => last.get(id) ?? []);
  };
}
