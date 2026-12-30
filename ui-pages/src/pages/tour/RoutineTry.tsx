import { useState } from "preact/hooks";
import type { Weekday } from "../../api";
import { checkTime } from "../../lib/validate";
import { useAction, useApi } from "../../ui/frame";

const TITLE = "Morning brief";
const PROMPT = "Look at my calendar for today and tell me what's on, in order. Point out clashes, and anything I should prepare.";
const WEEKDAYS: readonly Weekday[] = ["mon", "tue", "wed", "thu", "fri"];

/** A real routine, made from here with one thing to choose. */
export function RoutineTry({ made, onMade }: { readonly made: boolean; readonly onMade: () => void }) {
  const api = useApi();
  const act = useAction();
  const [time, setTime] = useState("08:00");
  const [busy, setBusy] = useState(false);
  const at = checkTime(time);
  const add = async () => {
    if (!at.ok) return;
    setBusy(true);
    const saved = await act(() => api.saveRoutine({ title: TITLE, prompt: PROMPT, schedule: { kind: "daily", time: at.value, days: WEEKDAYS } }), `${TITLE} runs every weekday at ${at.value}`);
    setBusy(false);
    if (saved) onMade();
  };
  return (
    <>
      <blockquote class="tr-quote">{PROMPT}</blockquote>
      <div class="tr-actions">
        {made ? (
          <button type="button" class="btn" onClick={() => act(() => api.openPage("routines", undefined, true))}>See your routines</button>
        ) : (
          <>
            <label class="tr-time">Every weekday at<input class="field mono" type="time" value={time} onInput={(e) => setTime(e.currentTarget.value)} /></label>
            <button type="button" class="btn primary" disabled={busy || !at.ok} onClick={add}>Add routine</button>
          </>
        )}
      </div>
    </>
  );
}
