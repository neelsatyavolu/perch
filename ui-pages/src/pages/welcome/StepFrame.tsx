import type preact from "preact";
import type { Ref } from "preact";

/** What each step hands the frame: its words, its content, and the one way forward. */
export type StepView = {
  readonly title: string;
  readonly lead: string;
  readonly body?: preact.ComponentChildren;
  /** Beside the buttons: why the way forward is waiting, or what leaving it for later means. */
  readonly hint?: string;
  readonly next: { readonly label: string; readonly onClick: () => void; readonly disabled?: boolean; readonly quiet?: boolean };
  /** Leaves the step for later, beside a way forward that does something. */
  readonly skip?: { readonly label: string; readonly onClick: () => void };
  readonly onBack?: () => void;
  /** Something was pressed and is being started: nothing can change until it has. */
  readonly hold?: boolean;
};

/**
 * One step: the words and content, then its buttons right under them. When the window is too short
 * for a step, the content scrolls and the buttons stay in view.
 */
export function StepFrame({ view, heading }: { readonly view: StepView; readonly heading: Ref<HTMLHeadingElement> }) {
  return (
    <main class="wl">
      <div class="wl-scroll">
        <h1 class="serif-title" ref={heading} tabIndex={-1}>{view.title}</h1>
        <p class="wl-lead">{view.lead}</p>
        {view.body && <fieldset class="wl-body" disabled={view.hold}>{view.body}</fieldset>}
      </div>
      <div class="wl-foot">
        {view.onBack && <button type="button" class="btn quiet" disabled={view.hold} onClick={view.onBack}>Back</button>}
        <span class="cap wl-hint" role="status">{view.hint ?? ""}</span>
        {view.skip && <button type="button" class="btn quiet" disabled={view.hold} onClick={view.skip.onClick}>{view.skip.label}</button>}
        <button type="button" class={view.next.quiet ? "btn" : "btn primary"} disabled={view.next.disabled || view.hold} onClick={view.next.onClick}>{view.next.label}</button>
      </div>
    </main>
  );
}
