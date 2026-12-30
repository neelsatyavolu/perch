import { useEffect, useRef, useState } from "preact/hooks";
import { useAction, useApi } from "../../ui/frame";
import { Progress } from "../../ui/Progress";
import { ASIDE_KINDS, BrowserStep, DataStep, kindList, PermissionStep } from "./ImportSteps";
import { useAccessOnReturn, useImport } from "./useImport";
import "./import.css";

type Step = "browser" | "data" | "access" | "run";
const STEPS: readonly { id: Step; label: string }[] = [
  { id: "browser", label: "Browser" }, { id: "data", label: "What to bring" }, { id: "access", label: "Permissions" }, { id: "run", label: "Import" },
];

/** The import wizard (spec 10). Setup has a one-screen version of its own (welcome/BringStep.tsx). */
export function ImportWizard() {
  const api = useApi();
  const act = useAction();
  const [asked] = useState(() => window.location.hash.slice(1));
  const imp = useImport({ browser: asked });
  const { browsers, browser, profiles, kinds, needs, plan, progress, done, failed } = imp;
  const [step, setStep] = useState<Step>("browser");
  const heading = useRef<HTMLHeadingElement>(null);

  // perch://import#chrome opens on that browser's data step.
  useEffect(() => {
    if (browsers.data?.some((b) => b.id === asked)) setStep("data");
  }, [browsers.data]);
  useAccessOnReturn(imp, step === "access");

  const go = (s: Step) => {
    setStep(s);
    requestAnimationFrame(() => heading.current?.focus());
  };
  const start = async () => {
    if (await imp.start()) go("run");
  };
  const next = async () => {
    if (step === "browser") return go("data");
    if (step === "access") return start();
    if (needs.length === 0) return start();
    await imp.checkAccess();
    return go("access");
  };
  const back = () => {
    imp.clear();
    go(step === "access" || step === "run" ? "data" : "browser");
  };
  const restart = () => {
    imp.clear();
    go("browser");
  };
  const at = STEPS.findIndex((s) => s.id === step);
  const ownBack = step === "data" || step === "access" || failed;
  const hasFoot = step !== "run" || failed || done;

  return (
    <main class="imp-page">
      <div class="imp">
        <h1 ref={heading} tabIndex={-1}>{done ? "Import finished" : failed ? "Import stopped" : "Import from another browser"}</h1>
        <ol class="steps-ol" aria-label="Steps">
          {STEPS.map((s, i) => (
            <li key={s.id} aria-current={i === at ? "step" : undefined} class={i < at ? "past" : ""}>{s.label}</li>
          ))}
        </ol>
        <section class="panel imp-body">
          {browsers.error && <p class="err-note">{browsers.error}</p>}
          {step === "browser" && !browsers.data && !browsers.error && <p class="mute" aria-busy="true">Looking for browsers on this Mac</p>}
          {step === "browser" && browsers.data && (
            <BrowserStep browsers={browsers.data} browser={browser} profiles={profiles} onBrowser={imp.pick} onToggleProfile={imp.toggleProfile} />
          )}
          {step === "data" && browser && (
            <>
              <DataStep browser={browser} kinds={kinds} onToggle={imp.toggleKind} />
              <p class="note">Tabs open asleep and load when you click them, so a large import doesn't slow the Mac down.</p>
              {browser.options.some((o) => ASIDE_KINDS.includes(o.kind)) && (
                <p class="note">Model sign-ins are not copied. You sign in again in Settings, so tokens never move between apps.</p>
              )}
            </>
          )}
          {step === "access" && browser && (
            <PermissionStep browser={browser} needs={needs} access={imp.access} csv={imp.csv} safariExport={imp.safariExport} left={plan.left} canGoAhead={plan.sent.length > 0}
              onChooseCsv={imp.chooseCsv} onChooseSafariExport={imp.chooseSafariExport} onOpenSettings={imp.openSettings} onRestart={() => act(() => api.restartPerch())} />
          )}
          {step === "run" && !progress && <p class="mute" role="status">Starting the import</p>}
          {step === "run" && progress?.state === "running" && <Progress progress={progress} label={`Importing from ${browser?.name ?? ""}`} />}
          {step === "run" && failed && (
            <p class="err-note" role="alert">{progress?.error ?? "The import stopped."} Anything imported before that point was kept.</p>
          )}
          {done && (
            <ul class="summary" aria-label="Imported">
              {(progress?.summary ?? []).map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
        </section>
        {hasFoot && (
          <div class="imp-foot">
            {ownBack && <button type="button" class="btn" onClick={back}>Back</button>}
            <span class="grow" />
            {step === "browser" && browsers.data && browsers.data.length > 0 && <button type="button" class="btn primary" disabled={!browser || profiles.length === 0} onClick={next}>Continue</button>}
            {step === "data" && <button type="button" class="btn primary" disabled={kinds.length === 0} onClick={next}>Continue</button>}
            {step === "access" && (
              <button type="button" class="btn primary" disabled={plan.sent.length === 0} onClick={next}>
                {plan.left.length > 0 && plan.sent.length > 0 ? `Import without ${kindList(plan.left)}` : "Start import"}
              </button>
            )}
            {failed && <button type="button" class="btn primary" onClick={start}>Try again</button>}
            {done && (
              <>
                <button type="button" class="btn" onClick={restart}>Import from another browser</button>
                <button type="button" class="btn primary" onClick={() => act(() => api.openPage("newtab"))}>Done</button>
              </>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
