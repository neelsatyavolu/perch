import type { PermissionMode } from "../../api";
import { MANAGED_NOTE } from "../../lib/managed";
import { useAction, useApi, useLoad } from "../../ui/frame";
import { Check, Icon, MessageSquare } from "../../ui/icons";
import { useManaged } from "../../ui/useManaged";

const ORDER: readonly PermissionMode[] = ["ask", "guard", "skip"];
const CHOICES: Readonly<Record<PermissionMode, { readonly label: string; readonly detail: string }>> = {
  ask: { label: "Ask", detail: "Checks with you before every change it makes." },
  guard: { label: "Guard", detail: "Does what you asked for. Checks before it sends, deletes or uploads anything you didn't." },
  skip: { label: "Skip confirmation", detail: "Keeps going without checking, except for payments and passwords." },
};
/** Real things an agent does, and the modes in which it stops to ask first (perchd's needsApproval). */
const EXAMPLES: readonly { readonly what: string; readonly asks: readonly PermissionMode[] }[] = [
  { what: "Read your calendar", asks: [] },
  { what: "Fill in the form you asked it to", asks: ["ask"] },
  { what: "Email someone you didn't mention", asks: ["ask", "guard"] },
  { what: "Buy a ticket, or change a password", asks: ["ask", "guard", "skip"] },
];

/** Step 3: how often the agent checks first, with what each choice means for the same four things. */
export function AskStep() {
  const api = useApi();
  const act = useAction();
  const perms = useLoad((a) => a.getPermissions());
  const { locked } = useManaged();
  const p = perms.data;
  if (!p) return perms.error ? <p class="err-note">{perms.error} You can choose this later in Settings.</p> : null;
  // A cap leaves the stricter modes open; locked without one, the organization has turned the agent off.
  const over = (m: PermissionMode) => (p.maxMode === null ? locked("permission-mode") : ORDER.indexOf(m) > ORDER.indexOf(p.maxMode));
  const pick = async (m: PermissionMode) => {
    const next = await act(() => api.setPermissionMode(m));
    if (next) perms.set(next);
  };
  return (
    <>
      <section class="panel wl-panel">
        <div class="pick-list" role="radiogroup" aria-label="When Perch asks first">
          {ORDER.map((m) => (
            <label key={m} class="pick data">
              <input type="radio" name="mode" checked={p.mode === m} disabled={over(m)} onChange={() => pick(m)} />
              <span class="pick-t">
                <span class="ink">{CHOICES[m].label}{m === "guard" && <span class="mute"> · Recommended</span>}</span>
                <span class="cap">{over(m) ? MANAGED_NOTE : CHOICES[m].detail}</span>
              </span>
            </label>
          ))}
        </div>
      </section>
      <section class="wl-examples" aria-label={`With ${CHOICES[p.mode].label}`} aria-live="polite">
        <h2>With {CHOICES[p.mode].label}</h2>
        <dl>
          {EXAMPLES.map((e) => {
            const asks = e.asks.includes(p.mode);
            return (
              <div key={e.what}>
                <dt>{e.what}</dt>
                <dd class={asks ? "asks" : undefined}><Icon of={asks ? MessageSquare : Check} size={14} />{asks ? "Asks you first" : "Goes ahead"}</dd>
              </div>
            );
          })}
        </dl>
      </section>
    </>
  );
}
