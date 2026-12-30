import type preact from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { PerchMark } from "../../ui/PerchMark";
import { Blossom, Petals } from "../../ui/Sakura";
import { createSound, type Sound } from "./sound";

/**
 * The welcome page fills the window: on first run Perch hides the tab strip and toolbar while it
 * shows, leaving only the window's own buttons at the top left, which the bar keeps clear of.
 */
export type Mute = { readonly muted: boolean; readonly toggle: () => void };

export function Stage({ mute, step, children }: { readonly mute?: Mute; readonly step?: { readonly at: number; readonly of: number }; readonly children: preact.ComponentChildren }) {
  return (
    <div class="wl-stage">
      <Petals />
      <header class="wl-top">
        <span class="wl-brand"><PerchMark size={20} />Perch</span>
        {step && (
          <ol class="wl-dots" aria-label={`Step ${step.at + 1} of ${step.of}`}>
            {Array.from({ length: step.of }, (_, i) => <li key={i} class={i < step.at ? "done" : i === step.at ? "on" : ""} />)}
          </ol>
        )}
        {mute && <button type="button" class="btn quiet wl-mute" onClick={mute.toggle}>{mute.muted ? "Sound off" : "Sound on"}</button>}
      </header>
      {children}
    </div>
  );
}

/** The mark assembling itself: the branch draws out, then the bird glides in and lands on it. */
export function LandingMark() {
  return (
    <svg class="wl-mark" viewBox="145 243 734 538" width="240" height="176" aria-hidden="true">
      <rect class="wl-mark-bar" x="169" y="708" width="686" height="42" rx="21" />
      <g class="wl-mark-bird">
        <path d="M232 757L407.4 378.7A192.5 192.5 0 1 1 633.6 645ZM638 403.5a22.75 22.75 0 1 0 45.5 0a22.75 22.75 0 1 0-45.5 0ZM757 382.5L848 426.3L753.5 466.5ZM548.8 645h21v72h-21ZM601.3 634.5h21v82.5h-21Z" />
        {/* Sakura mode: a blossom on the bird's head. */}
        <g transform="translate(520 280)">
          <g class="wl-mark-blossom">
            <Blossom r={64} />
          </g>
        </g>
      </g>
    </svg>
  );
}

/** The page's sounds, with a mute switch; one audio context for the life of the page. */
export function useSound(): { readonly sound: Sound; readonly mute: Mute } {
  const ref = useRef<Sound | null>(null);
  if (!ref.current) ref.current = createSound();
  const sound = ref.current;
  const [muted, setMuted] = useState(false);
  useEffect(() => () => sound.close(), [sound]);
  const toggle = () => {
    sound.setMuted(!muted);
    setMuted(!muted);
  };
  return { sound, mute: { muted, toggle } };
}
