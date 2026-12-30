/**
 * How this chat works, in one sheet over the composer: when Perch asks, which model, how much
 * effort, and Fast mode for a ChatGPT model. The composer's one button names the mode and the
 * model and opens it; Escape closes it and puts focus back there.
 */

import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { ChatSettings, Mode, ModelInfo } from "../api/types";
import { Icon } from "./icon";
import { EFFORT_LABEL, fitEffort, ModelMenu, modelName } from "./model-menu";
import { ProviderMark } from "./provider-mark";

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: "ask", label: "Ask", hint: "Before every change" },
  { value: "guard", label: "Guard", hint: "Before buying, and before sends or deletes you didn’t ask for" },
  { value: "skip", label: "Skip confirmation", hint: "Only before payments" },
];

/** Models that run on the ChatGPT subscription (through Codex) take OpenAI's fast tier. */
export const takesFastMode = (modelId: string | undefined): boolean => Boolean(modelId?.startsWith("codex:"));

type Props = {
  settings: ChatSettings;
  /** Absent until Perch has said which there are. */
  models: ModelInfo[] | undefined;
  onSettings: (patch: Partial<ChatSettings>) => void;
  /** Opens Perch's settings, where models are signed in. */
  onOpenSettings?: () => void;
};

export function SettingsMenu({ settings, models: known, onSettings, onOpenSettings }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const models = known ?? [];
  const model = models.find((m) => m.id === settings.model);
  const modelLabel = model ? modelName(model.label) : models.length ? "Pick a model" : known ? "No model signed in" : "Connecting";
  const mode = MODES.find((m) => m.value === settings.mode) ?? MODES[1]!;
  const fast = takesFastMode(model?.id);
  const effort = model?.efforts.length ? `${EFFORT_LABEL[settings.effort]} effort` : "";
  const summary = [mode.label, modelLabel, effort, fast && settings.fast ? "Fast mode" : ""].filter(Boolean).join(", ");

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>("input:checked")?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  return (
    <div
      class="menu-wrap set-wrap"
      ref={root}
      onFocusOut={(e) => {
        const to = e.relatedTarget as Node | null;
        if (to && !root.current?.contains(to)) setOpen(false);
      }}
    >
      <button ref={button} type="button" class="pill set-btn" aria-haspopup="dialog" aria-expanded={open} aria-label={`Chat settings: ${summary}`} title={summary} onClick={() => setOpen(!open)}>
        <Icon name="shield" size={14} />
        {/* Ask and Guard fold to the shield in a narrow side chat; Skip confirmation always says so. */}
        <span class={settings.mode === "skip" ? "set-mode" : "set-mode mode-t"}>{mode.label}</span>
        <span class="pill-t set-model">
          {model && <ProviderMark provider={model.provider} size={12} />}
          {modelLabel}
        </span>
        <Icon name="down" size={12} />
      </button>
      {open && (
        // tabIndex -1: a click on plain text keeps focus in the sheet, so it stays open.
        <div
          class="menu set-pop"
          role="dialog"
          aria-label="Chat settings"
          tabIndex={-1}
          onKeyDown={(e) => {
            // The model list inside closes itself on Escape first.
            if (e.key !== "Escape" || e.defaultPrevented) return;
            e.preventDefault();
            setOpen(false);
            button.current?.focus();
          }}
        >
          <fieldset class="set-modes">
            <legend>When should Perch ask you?</legend>
            {MODES.map((m) => (
              <label key={m.value} class={m.value === settings.mode ? "set-opt on" : "set-opt"}>
                <span>
                  {m.label}
                  <span class="set-hint">{m.hint}</span>
                </span>
                <input type="radio" name={`${id}-mode`} value={m.value} checked={m.value === settings.mode} onChange={() => onSettings({ mode: m.value })} />
              </label>
            ))}
          </fieldset>
          <div class="set-row">
            <span>Model</span>
            {models.length > 0 ? (
              <ModelMenu
                models={models}
                selected={settings.model}
                onSettings={onOpenSettings}
                onPick={(next) => {
                  const fit = fitEffort(next.efforts, settings.effort);
                  onSettings({ model: next.id, ...(fit !== settings.effort ? { effort: fit } : {}) });
                }}
              >
                {model && <ProviderMark provider={model.provider} size={12} />}
                {modelLabel}
              </ModelMenu>
            ) : !known ? (
              <span class="set-hint">Connecting</span>
            ) : onOpenSettings ? (
              <button type="button" class="btn small" onClick={onOpenSettings}>
                Sign in to a model
              </button>
            ) : (
              <span class="set-hint">None signed in</span>
            )}
          </div>
          {model && model.efforts.length > 0 && (
            <fieldset class="set-effort">
              <legend>Effort</legend>
              <div class={model.efforts.length > 5 ? "seg two" : "seg"}>
                {model.efforts.map((e) => (
                  <label key={e} class={e === settings.effort ? "on" : undefined}>
                    <input type="radio" class="sr" name={`${id}-effort`} value={e} checked={e === settings.effort} onChange={() => onSettings({ effort: e })} />
                    {EFFORT_LABEL[e]}
                  </label>
                ))}
              </div>
              <p class="set-hint">Higher effort thinks longer and uses more of your plan.</p>
            </fieldset>
          )}
          {fast && (
            <div class="set-row">
              <span>
                <span id={`${id}-fast`}>Fast mode</span>
                <span class="set-hint" id={`${id}-fast-h`}>Quicker replies that use more of your ChatGPT plan’s limits.</span>
              </span>
              <button type="button" role="switch" class="switch" aria-checked={settings.fast === true} aria-labelledby={`${id}-fast`} aria-describedby={`${id}-fast-h`} onClick={() => onSettings({ fast: settings.fast !== true })} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
