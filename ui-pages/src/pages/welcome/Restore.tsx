import { useEffect, useRef, useState } from "preact/hooks";
import { errorText, useApi, useLoad } from "../../ui/frame";
import { RestoreForm } from "../settings/Backup";
import { Stage } from "./Stage";

const RESTORE_CHECK_MS = 3000;

/** perch://welcome#restore: this Mac has Perch data but not its key (spec 11.1). */
export function Restore({ onDone }: { readonly onDone: () => void }) {
  const api = useApi();
  const [restored, setRestored] = useState(false);
  const [confirmFresh, setConfirmFresh] = useState(false);
  const [freshError, setFreshError] = useState<string | null>(null);
  // The button that opens the confirmation goes away with it, so focus moves into the confirmation
  // and comes back to that button on Cancel.
  const cancelRef = useRef<HTMLButtonElement>(null);
  const askRef = useRef<HTMLButtonElement>(null);
  const confirm = (open: boolean) => {
    setConfirmFresh(open);
    requestAnimationFrame(() => (open ? cancelRef : askRef).current?.focus());
  };

  const startFresh = async () => {
    setFreshError(null);
    try {
      await api.startFresh();
      onDone();
    } catch (e) {
      setFreshError(errorText(e));
    }
  };

  return (
    <Stage>
    <main class="wl wl-restore"><div class="wl-scroll">
      <h1 class="serif-title" tabIndex={-1}>Restore your Perch data</h1>
      <p class="wl-lead">This Mac has your Perch data but not its key. Enter your recovery key to unlock it.</p>
      <div class="wl-body"><RestoreForm onRestored={() => setRestored(true)} /></div>
      {restored ? (
        <div class="wl-actions">
          <button type="button" class="btn primary" onClick={onDone}>Continue</button>
        </div>
      ) : confirmFresh ? (
        <div class="wl-body restore-confirm" role="alert">
          <p>Perch moves the old data aside, untouched, and starts with an empty memory and no chats. Your recovery key still opens the old data if you find it later.</p>
          <div>
            <button type="button" class="btn" ref={cancelRef} onClick={() => confirm(false)}>Cancel</button>
            <button type="button" class="btn primary" onClick={startFresh}>Start fresh</button>
          </div>
          {freshError && <p class="field-error">{freshError}</p>}
        </div>
      ) : (
        <div class="wl-actions">
          <button type="button" class="btn quiet" ref={askRef} onClick={() => confirm(true)}>I don't have my recovery key</button>
        </div>
      )}
    </div></main>
    </Stage>
  );
}

/** The restore view shows for #restore, or when the browser says this Mac's data has no key. */
export function useRestoreView() {
  const [asked] = useState(() => window.location.hash === "#restore");
  const [done, setDone] = useState(false);
  const security = useLoad((a) => a.getSecurity());
  // A browser that never answers shouldn't leave a blank window: after a few seconds, show setup.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), RESTORE_CHECK_MS);
    return () => clearTimeout(timer);
  }, []);
  const loading = !asked && !waited && !security.data && !security.error;
  const show = !done && (asked || Boolean(security.data?.needsRestore));
  const finish = () => {
    setDone(true);
    if (window.location.hash === "#restore") history.replaceState(null, "", window.location.pathname + window.location.search);
  };
  return { loading, show, finish };
}
