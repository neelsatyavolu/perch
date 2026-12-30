import { Restore, useRestoreView } from "./Restore";
import { Setup } from "./Setup";
import "./welcome.css";

/** The first-run welcome: four short steps, every one of which can be left for later. */
export function Welcome() {
  const restore = useRestoreView();
  if (restore.loading) return null;
  if (restore.show) return <Restore onDone={restore.finish} />;
  return <Setup />;
}
