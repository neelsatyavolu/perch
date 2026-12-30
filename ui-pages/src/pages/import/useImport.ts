import { useEffect, useRef, useState } from "preact/hooks";
import type { DetectedBrowser, FileChoice, ImportKind, ImportNeed, JobId, SystemAccess } from "../../api";
import { useAction, useApi, useLoad } from "../../ui/frame";
import { useJob } from "../../ui/useJob";
import { importPlan } from "./ImportSteps";

const toggled = <T,>(list: readonly T[], x: T): readonly T[] => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);
const defaultKinds = (b: DetectedBrowser): readonly ImportKind[] => b.options.filter((o) => o.available).map((o) => o.kind);

/** What the person has to do something about first; the Keychain and a primary password only bring up a question of their own. */
const ACTS: readonly ImportNeed[] = ["full-disk-access", "csv-export", "safari-export"];

/** What was picked before Perch restarted for a permission. */
export type ImportPick = { readonly browser: string; readonly profiles?: readonly string[]; readonly kinds?: readonly ImportKind[] };

/**
 * One import, from picking a browser to the finished job: what the import page's wizard and
 * setup's single screen share. `initial` is what to start on; otherwise it's the one used
 * most recently (the list comes in that order).
 */
export function useImport(initial?: ImportPick) {
  const api = useApi();
  const act = useAction();
  const browsers = useLoad((a) => a.detectBrowsers());
  const [browser, setBrowser] = useState<DetectedBrowser | null>(null);
  /** The profiles to import, in the order the browser lists them; the first is picked to start. */
  const [profiles, setProfiles] = useState<readonly string[]>([]);
  const [kinds, setKinds] = useState<readonly ImportKind[]>([]);
  const [access, setAccess] = useState<SystemAccess | null>(null);
  const [csv, setCsv] = useState<FileChoice | null>(null);
  const [safariExport, setSafariExport] = useState<FileChoice | null>(null);
  const [jobId, setJobId] = useState<JobId | null>(null);
  const progress = useJob(jobId);
  // Set once the person picks a browser, so the automatic pick below never overrides theirs.
  const picked = useRef(false);
  /** An import is being asked for: a second click on Import mustn't start another. */
  const starting = useRef(false);

  const choose = (b: DetectedBrowser) => {
    setBrowser(b);
    setProfiles(b.profiles[0] ? [b.profiles[0].id] : []);
    setKinds(defaultKinds(b));
    setCsv(null);
    setSafariExport(null);
  };
  useEffect(() => {
    const list = browsers.data;
    if (!list?.length || picked.current) return;
    const before = list.find((b) => b.id === initial?.browser);
    choose(before ?? list[0]!);
    if (!before) return;
    // Only what is still there comes back, and nothing that had been left out.
    if (initial?.profiles) setProfiles(initial.profiles.filter((id) => before.profiles.some((p) => p.id === id)));
    if (initial?.kinds) setKinds(defaultKinds(before).filter((k) => initial.kinds!.includes(k)));
  }, [browsers.data]);

  const needs: readonly ImportNeed[] = browser
    ? [...new Set(browser.options.filter((o) => kinds.includes(o.kind) && o.needs).map((o) => o.needs!))]
    : [];
  // Whatever lacks its file or permission stays behind, and everything else comes over.
  const plan = browser
    ? importPlan({ browser, kinds, csv: Boolean(csv), safariExport: Boolean(safariExport), fullDiskAccess: access?.fullDiskAccess ?? null })
    : { sent: kinds, left: [] };

  const checkAccess = async () => {
    const now = await act(() => api.getSystemAccess());
    if (now) setAccess(now);
    return now ?? access;
  };
  /** Starts the import and says whether it did. */
  const start = async (): Promise<boolean> => {
    if (!browser || starting.current) return false;
    starting.current = true;
    setJobId(null);
    // A chosen file goes only with what needs it still ticked; unticking on the way back drops it.
    const passwordsCsv = needs.includes("csv-export") ? csv?.id : undefined;
    const exportId = needs.includes("safari-export") ? safariExport?.id : undefined;
    const ordered = browser.profiles.map((p) => p.id).filter((p) => profiles.includes(p));
    const id = await act(() => api.startImport({
      browser: browser.id, profile: ordered[0] ?? "", ...(ordered.length > 1 ? { profiles: ordered } : {}), kinds: plan.sent,
      ...(passwordsCsv ? { passwordsCsv } : {}), ...(exportId ? { safariExport: exportId } : {}),
    })).finally(() => (starting.current = false));
    if (id) setJobId(id);
    return Boolean(id);
  };

  const done = progress?.state === "done";
  const failed = progress?.state === "failed";
  return {
    browsers, browser, profiles, kinds, needs, access, csv, safariExport, plan, progress, done, failed,
    running: jobId !== null && !done && !failed,
    /** What stands between the person and everything they ticked, given what macOS allows now. */
    waitingOn: (now: SystemAccess | null) => needs.filter((n) => ACTS.includes(n) && !(n === "full-disk-access" && now?.fullDiskAccess)),
    pick: (b: DetectedBrowser) => {
      picked.current = true;
      choose(b);
    },
    toggleProfile: (id: string) => setProfiles((x) => toggled(x, id)),
    toggleKind: (k: ImportKind) => setKinds((x) => toggled(x, k)),
    chooseCsv: async () => setCsv((await act(() => api.chooseFile("passwords-csv"))) ?? csv),
    chooseSafariExport: async () => setSafariExport((await act(() => api.chooseFile("safari-export"))) ?? safariExport),
    openSettings: async () => {
      await act(() => api.openFullDiskAccess());
      await checkAccess();
    },
    checkAccess,
    start,
    /** Forgets the job, to change something and import again. */
    clear: () => setJobId(null),
  };
}
export type Import = ReturnType<typeof useImport>;

/** Coming back from System Settings, the Full Disk Access line shows what was turned on there. */
export function useAccessOnReturn(imp: Import, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    const recheck = () => void imp.checkAccess();
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [on]);
}
