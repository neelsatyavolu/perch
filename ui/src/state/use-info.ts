/** The models and defaults a page shows, loaded again whenever what it has may be missing or out of date. */

import { type StateUpdater, useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { Client } from "../api/client";
import type { AppInfo } from "../api/types";

export function useInfo(client: Client, setError: (next: StateUpdater<string | null>) => void) {
  const [info, setInfo] = useState<AppInfo | null>(null);

  // A page can open before Perch's agent is up; the page loads this again once it connects.
  const failed = useRef<string | null>(null);
  const loadInfo = useCallback(() => {
    void client
      .info()
      .then((next) => {
        setInfo(next);
        setError((shown) => (shown === failed.current ? null : shown));
      })
      .catch((e: Error) => {
        failed.current = e.message;
        setError(e.message);
      });
  }, [client]);

  // Back from signing in to a model in Settings.
  const missing = !info?.models.length;
  useEffect(() => {
    if (!missing) return;
    window.addEventListener("focus", loadInfo);
    return () => window.removeEventListener("focus", loadInfo);
  }, [missing, loadInfo]);

  return { info, setInfo, loadInfo };
}
