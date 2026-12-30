import { useEffect, useRef, useState } from "preact/hooks";
import type { Provider } from "../../api";
import { useAction, useApi, useLoad } from "../../ui/frame";
import { useImport } from "../import/useImport";
import "../import/import.css";
import { AskStep } from "./AskStep";
import { useBringStep } from "./BringStep";
import { ConnectStep } from "./ConnectStep";
import { LookStep } from "./LookStep";
import { loadPlace, savePlace, STEPS, type StepId } from "./place";
import { LandingMark, Stage, useSound } from "./Stage";
import { StepFrame, type StepView } from "./StepFrame";

/** The opening chime lands as the bird settles on the bar. */
const CHIME_MS = 700;

export function Setup() {
  const api = useApi();
  const act = useAction();
  const providers = useLoad((a) => a.listProviders());
  const composer = useLoad((a) => a.getComposer());
  const [resumed] = useState(loadPlace);
  const [step, setStep] = useState<StepId | null>(resumed?.step ?? null);
  const imp = useImport(resumed?.pick);
  const [imported, setImported] = useState(resumed?.imported ?? false);
  const [memory, setMemory] = useState(resumed?.memory ?? true);
  const pick = imp.browser ? { browser: imp.browser.id, profiles: imp.profiles, kinds: imp.kinds } : resumed?.pick;
  useEffect(() => savePlace(step ? { step, imported, memory, ...(pick ? { pick } : {}) } : null), [step, imported, memory, JSON.stringify(pick)]);
  const heading = useRef<HTMLHeadingElement>(null);
  // Finish runs once at a time; Build my memory starts once even if finishing is tried again.
  const [finishing, setFinishing] = useState(false);
  const memoryNote = useRef<string | null>(null);
  const { sound, mute } = useSound();
  useEffect(() => {
    const timer = setTimeout(() => sound.play("open"), CHIME_MS);
    return () => clearTimeout(timer);
  }, [sound]);

  const connected = (providers.data ?? []).filter((p) => p.state === "connected");
  // Claude Code runs chats and tasks, but not Perch's own background work (memory, routines).
  // An API key or a local model is the other way round: background work, but no chats.
  const canChat = (composer.data?.models.length ?? 0) > 0;
  const runsMemory = canChat && connected.some((p) => p.id !== "claude-code");
  const onProvider = async (p: Provider) => {
    providers.set((providers.data ?? []).map((x) => (x.id === p.id ? p : x)));
    composer.reload();
    if (p.state !== "connected") return;
    sound.play("step");
    await act(() => api.completeOnboardingStep("models"));
  };
  useEffect(() => {
    if (!imp.done) return;
    setImported(true);
    sound.play("step");
    void act(() => api.completeOnboardingStep("import"));
  }, [imp.done]);

  const go = (next: StepId | null) => {
    sound.play("step");
    setStep(next);
  };
  // Each new screen is announced from its heading.
  const at = step ? STEPS.indexOf(step) : -1;
  const next = () => go(STEPS[at + 1] ?? null);
  const back = () => setStep(STEPS[at - 1] ?? null);

  const finish = async () => {
    if (finishing) return;
    setFinishing(true);
    try {
      sound.play("done");
      await act(() => api.completeOnboardingStep("appearance"));
      // Memory from what came over builds in a chat of its own, in a tab behind this one. Memory
      // that came over from Aside may already be enough; then nothing is built ("memory-ready"). The
      // tour says which, or that it couldn't start ("memory-failed") or has no AI to run on yet
      // ("memory-later"), since this page closes.
      if (imported && memory && memoryNote.current === null) {
        if (!runsMemory) memoryNote.current = "memory-later";
        else {
          const started = await act(() => api.startMemoryChat());
          memoryNote.current = started ? (started.chatId ? "memory" : "memory-ready") : "memory-failed";
          if (started) await act(() => api.completeOnboardingStep("memory"));
        }
      }
      // If saving fails, stay here (the error shows) rather than leave and see setup again next launch.
      if (!(await act(() => api.finishOnboarding().then(() => true)))) return;
      savePlace(null);
      await act(() => api.openPage("tour", memoryNote.current ?? undefined));
    } finally {
      setFinishing(false);
    }
  };

  const bring = useBringStep({ imp, imported, memory, onMemory: setMemory, onNext: next, onBack: back });
  const views: Readonly<Record<StepId, StepView>> = {
    bring,
    connect: {
      title: "Connect your AI",
      lead: "Perch's agent runs on a plan you already have. One is enough.",
      body: providers.error
        ? <p class="err-note">{providers.error} <button type="button" class="btn quiet sm" onClick={providers.reload}>Try again</button></p>
        : providers.data && <ConnectStep providers={providers.data} canChat={canChat} onChange={onProvider} />,
      ...(connected.length === 0 ? { hint: canChat ? "Chats can already use Codex on this Mac." : "Perch still works as a browser without one." } : {}),
      next: connected.length > 0 ? { label: "Continue", onClick: next } : { label: "Set up later", onClick: next, quiet: true },
      onBack: back,
    },
    ask: {
      title: "When should it ask you?",
      lead: "Choose how often it checks with you. You can change this later in Settings.",
      body: <AskStep />,
      next: { label: "Continue", onClick: next },
      onBack: back,
    },
    look: {
      title: "Make it yours",
      lead: "Pick a look. You can change it any time in Settings.",
      body: <LookStep />,
      next: { label: "Finish", onClick: () => void finish(), disabled: finishing },
      onBack: back,
    },
  };
  const view = step ? views[step] : null;
  const shown = view?.title ?? "";
  const first = useRef(true);
  useEffect(() => {
    // The opening screen keeps focus where the browser puts it.
    if (!first.current) heading.current?.focus();
    first.current = false;
  }, [shown]);

  if (!view) {
    return (
      <Stage mute={mute}>
        <main class="wl-hero">
          <LandingMark />
          <h1 class="serif-title" ref={heading} tabIndex={-1}>Welcome to Perch</h1>
          <p class="wl-lead">A browser with an agent that works on the sites you're signed in to. What it learns stays on this Mac, encrypted.</p>
          <button type="button" class="btn primary" onClick={() => go("bring")}>Get started</button>
          <p class="cap">Four short steps. You can skip any of them.</p>
        </main>
      </Stage>
    );
  }
  return (
    <Stage mute={mute} step={{ at, of: STEPS.length }}>
      <StepFrame key={shown} view={view} heading={heading} />
    </Stage>
  );
}
