import { useState } from "preact/hooks";
import type { DetectedBrowser, ImportNeed, SystemAccess } from "../../api";
import { useAction, useApi } from "../../ui/frame";
import { ChevronDown, Icon } from "../../ui/icons";
import { Progress } from "../../ui/Progress";
import { BrowserStep, DataStep, kindList, PermissionStep } from "../import/ImportSteps";
import { useAccessOnReturn, type Import } from "../import/useImport";
import type { StepView } from "./StepFrame";

/** Browsers shown before "Show more": the ones used lately come first. */
const SHOWN = 4;
const COUNT_WORDS = ["", "one thing", "two things", "three things"];

type Props = {
  readonly imp: Import;
  readonly imported: boolean;
  readonly memory: boolean;
  readonly onMemory: (on: boolean) => void;
  readonly onNext: () => void;
  readonly onBack: () => void;
};

/** What macOS asks while the import runs, said beforehand so it isn't a surprise. */
function askNote(browser: DetectedBrowser, needs: readonly ImportNeed[]): string | null {
  if (needs.includes("keychain")) return `macOS will ask to unlock ${browser.name}'s Keychain item. Choose Allow, and your passwords and sign-ins come too.`;
  if (needs.includes("primary-password")) return `If ${browser.name} has a primary password, Perch asks you to type it.`;
  return null;
}

function Picker({ imp }: { readonly imp: Import }) {
  const [all, setAll] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const { browser, kinds } = imp;
  const list = imp.browsers.data ?? [];
  // A picked browser is never hidden behind "Show more" (setup can reopen on any of them).
  const short = list.length > SHOWN && !all && list.indexOf(browser!) < SHOWN;
  const note = browser && askNote(browser, imp.needs);
  return (
    <>
      <section class="panel wl-panel">
        <BrowserStep browsers={short ? list.slice(0, SHOWN) : list} browser={browser} profiles={imp.profiles} onBrowser={imp.pick} onToggleProfile={imp.toggleProfile} />
        {short && <button type="button" class="btn quiet sm wl-more" onClick={() => setAll(true)}>Show {list.length - SHOWN} more</button>}
      </section>
      {browser && (
        <div class="wl-what">
          <p>{kinds.length === 0 ? "Nothing is ticked, so nothing comes over." : <>Comes over: {kindList(kinds)}.</>}</p>
          <button type="button" class="btn quiet sm wl-disclose" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>Choose what to bring<Icon of={ChevronDown} size={14} /></button>
          {choosing && <section class="panel wl-panel"><DataStep browser={browser} kinds={kinds} onToggle={imp.toggleKind} /></section>}
          {note && <p class="note">{note}</p>}
        </div>
      )}
    </>
  );
}

/** Step 1: pick a browser, press Import. Everything else shows only when it's needed. */
export function useBringStep({ imp, imported, memory, onMemory, onNext, onBack }: Props): StepView {
  const api = useApi();
  const act = useAction();
  /** Something has to be done in macOS or the other browser first; shown after Import is pressed. */
  const [asking, setAsking] = useState<readonly ImportNeed[] | null>(null);
  /** From the press until the import exists: changing browser or leaving then would import the wrong thing. */
  const [starting, setStarting] = useState(false);
  useAccessOnReturn(imp, asking !== null);
  const { browsers, browser, plan, progress } = imp;
  const name = browser?.name ?? "";

  const start = async () => {
    setStarting(true);
    await imp.start();
    setStarting(false);
  };
  const press = async () => {
    setStarting(true);
    const access: SystemAccess | null = imp.needs.includes("full-disk-access") ? await imp.checkAccess() : null;
    const waiting = imp.waitingOn(access);
    if (waiting.length > 0) setAsking(waiting);
    else await imp.start();
    setStarting(false);
  };
  const startOver = () => {
    imp.clear();
    setAsking(null);
  };

  if (imp.done) {
    return {
      title: "Your things are here",
      lead: `Copied from ${name}, which is just as you left it.`,
      body: (
        <>
          <section class="panel wl-panel">
            <ul class="wl-came" aria-label="Imported">
              {(progress?.summary ?? []).map((line) => <li key={line}>{line}</li>)}
            </ul>
          </section>
          <label class="pick data wl-check">
            <input type="checkbox" checked={memory} onChange={() => onMemory(!memory)} />
            <span class="pick-t">
              <span class="ink">Build my memory from what came over</span>
              <span class="cap">So Perch knows who you are when you ask for something. It's kept on this Mac, encrypted, and you can read or delete any of it.</span>
            </span>
          </label>
        </>
      ),
      next: { label: "Continue", onClick: onNext },
      skip: { label: "Import another browser", onClick: startOver },
      onBack,
    };
  }
  if (imp.failed) {
    return {
      title: "The import stopped",
      lead: "Anything that came over before that was kept.",
      body: <p class="err-note" role="alert">{progress?.error ?? `Perch couldn't finish reading ${name}.`}</p>,
      next: { label: "Try again", onClick: () => void start() },
      hold: starting,
      skip: { label: "Continue without it", onClick: onNext },
      onBack: startOver,
    };
  }
  if (imp.running) {
    return {
      title: `Copying from ${name}`,
      lead: "Your tabs arrive asleep and load when you open them, so they don't slow this Mac down.",
      body: <section class="panel wl-panel wl-run">{progress?.state === "running" ? <Progress progress={progress} label={`Importing from ${name}`} /> : <p class="mute" role="status">Starting the import</p>}</section>,
      next: { label: "Importing…", onClick: () => undefined, disabled: true },
    };
  }
  if (asking && browser) {
    const some = plan.sent.length > 0;
    return {
      title: `${name} needs ${COUNT_WORDS[asking.length] ?? "a few things"} first`,
      lead: some && plan.left.length > 0 ? `This is for your ${kindList(plan.left)}. The rest can come over without it.` : "Then everything you picked can come over.",
      body: (
        <section class="panel wl-panel">
          <PermissionStep browser={browser} needs={asking} access={imp.access} csv={imp.csv} safariExport={imp.safariExport} left={[]} canGoAhead={some}
            onChooseCsv={imp.chooseCsv} onChooseSafariExport={imp.chooseSafariExport} onOpenSettings={imp.openSettings} onRestart={() => act(() => api.restartPerch())} />
        </section>
      ),
      next: { label: some && plan.left.length > 0 ? "Import the rest" : "Import", onClick: () => void start(), disabled: !some },
      hold: starting,
      skip: { label: "Skip for now", onClick: onNext },
      onBack: startOver,
    };
  }

  const none = browsers.data?.length === 0;
  if (none) {
    return {
      title: "Bring your things over",
      lead: "Perch found no other browser on this Mac, so there's nothing to copy.",
      next: { label: "Continue", onClick: onNext },
      onBack,
    };
  }
  return {
    title: "Bring your things over",
    lead: "Pick the browser you use now. Perch copies from it and changes nothing there.",
    body: browsers.error
      ? <p class="err-note">{browsers.error} <button type="button" class="btn quiet sm" onClick={browsers.reload}>Look again</button></p>
      : browsers.data ? <Picker imp={imp} /> : <p class="mute" aria-busy="true">Looking for browsers on this Mac</p>,
    next: { label: "Import", onClick: () => void press(), disabled: !browser || imp.profiles.length === 0 || imp.kinds.length === 0 },
    skip: { label: imported ? "Continue" : "Skip for now", onClick: onNext },
    onBack,
    hold: starting,
  };
}
