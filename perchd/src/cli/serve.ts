/** `perch serve`: runs perchd in the foreground until it is stopped. */

import { mkdirSync } from "node:fs";
import { Browser } from "../browser/browser";
import { browserExecutable, startDaemon } from "../daemon/daemon";
import { FileKeychain, MacKeychain } from "../daemon/keychain";
import { startPolicyWatcher } from "../policy/watch";
import { parseArgs } from "./args";
import { perchAppOf, serveThroughApp } from "./serve-app";
import { pathsFor, type CliIO } from "./io";

export async function serve(argv: string[], io: CliIO): Promise<number> {
  // Perch started this perchd and handed it CDP and its settings (src/cli/serve-browser.ts).
  if (argv.includes("--browser-fds")) {
    const { serveInBrowser } = await import("./serve-browser");
    return serveInBrowser(io);
  }
  // One failed background promise is logged, not a reason for perchd (and every session) to exit.
  process.on("unhandledRejection", (error) => io.stderr(`perchd: unhandled rejection: ${String(error)}\n`));
  const a = parseArgs(argv, { flags: ["--headless"], options: ["--browser"] });
  const paths = pathsFor(io);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const explicit = a.options.get("--browser") ?? io.env.PERCH_BROWSER;
  const executable = browserExecutable(explicit);
  // Perch runs its own perchd: open it rather than start a second Perch (serve-app.ts). This is
  // also what a client's autostart lands on, from any version of the client.
  const app = explicit || a.flags.has("--headless") ? null : perchAppOf(executable);
  if (app) return serveThroughApp(app, paths.socket, io);
  const policy = startPolicyWatcher();
  const daemon = await startDaemon({
    policy,
    paths,
    keychain: io.keychain ?? new FileKeychain(paths.clientTokensDir),
    sealKeychain: io.keychain ? undefined : new MacKeychain("Perch registry"),
    launch: () => Browser.launch({ userDataDir: paths.profileDir, executable, headless: a.flags.has("--headless") }),
  });
  io.stderr(`perchd ${process.pid} listening on ${paths.socket}\n`);
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  await daemon.stop();
  policy.stop();
  return 0;
}
