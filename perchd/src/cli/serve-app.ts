/**
 * `perch serve` when the browser it would start is Perch. Perch runs its own perchd
 * (serve-browser.ts), so this opens Perch in the background and waits for that perchd's socket.
 * It used to start a second Perch on a profile of its own instead: that one is not signed in, its
 * agent tabs show in a window on screen, and once it held the socket a relaunched Perch's own
 * perchd fell back to a private socket no client knew about.
 */

import { socketInUse } from "../daemon/server";

export type AppServeDeps = {
  /** Opens the app without bringing it to the front; false when `open` failed. */
  open(app: string): Promise<boolean>;
  answering(socket: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
};

const WAIT_MS = 60_000;
const POLL_MS = 250;

const realDeps: AppServeDeps = {
  open: async (app) => (await Bun.spawn(["open", "-g", app], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited) === 0,
  answering: socketInUse,
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
};

/** The Perch.app a browser executable belongs to, or null when it is another browser. */
export function perchAppOf(executable: string | undefined): string | null {
  return (executable && /^(.*?\/Perch\.app)\/Contents\/MacOS\/Perch$/.exec(executable)?.[1]) || null;
}

export async function serveThroughApp(
  app: string,
  socket: string,
  io: { stderr(text: string): void },
  deps: AppServeDeps = realDeps,
  waitMs: number = WAIT_MS,
): Promise<number> {
  if (!(await deps.open(app))) {
    io.stderr(`perchd: could not open ${app}\n`);
    return 1;
  }
  const until = deps.now() + waitMs;
  while (deps.now() < until) {
    if (await deps.answering(socket)) {
      io.stderr(`perchd: opened ${app}; its own perchd is listening on ${socket}\n`);
      return 0;
    }
    await deps.sleep(POLL_MS);
  }
  io.stderr(`perchd: opened ${app}, but its perchd is not listening on ${socket}. If Perch was already open, quit and reopen Perch.\n`);
  return 1;
}
