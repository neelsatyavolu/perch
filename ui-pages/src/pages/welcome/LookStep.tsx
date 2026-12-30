import { ACCENTS, ACCENT_NAMES, PICKER_THEMES, THEMES } from "../../theme/tokens";
import { DefaultBrowserRow } from "../../ui/DefaultBrowserRow";
import { useAppearance } from "../../ui/frame";
import { Swatches } from "../../ui/Swatches";

/** Step 4: the theme repaints this page as it's picked. */
export function LookStep() {
  const { appearance: a, update } = useAppearance();
  const t = THEMES[a.theme];
  return (
    <>
      <div class="label wl-themes"><span>Theme</span>
        <Swatches label="Theme" value={a.theme} onChange={(theme) => update({ theme })} options={PICKER_THEMES.map((n) => ({ value: n, label: THEMES[n].label, bg: THEMES[n].card, fg: THEMES[n].ink }))} />
      </div>
      <div class="label wl-accents"><span>Accent</span>
        <Swatches label="Accent" value={a.accent} onChange={(accent) => update({ accent })} options={ACCENT_NAMES.map((n) => ({ value: n, label: ACCENTS[n].label, bg: t.card, fg: t.dark ? ACCENTS[n].dark : ACCENTS[n].light }))} />
      </div>
      <div class="card"><DefaultBrowserRow /></div>
    </>
  );
}
