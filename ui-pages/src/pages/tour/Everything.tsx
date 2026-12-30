import type { PageId } from "../../api";
import { AgentsRow } from "../../ui/AgentsRow";
import { DefaultBrowserRow } from "../../ui/DefaultBrowserRow";
import { useAction, useApi } from "../../ui/frame";
import { Group, LinkRow, Row } from "../../ui/Row";
import { Keys } from "./Keys";

/** Something Perch does: `opens` is the page that has it, `keys` the shortcut, `where` the menu. */
type Feature = {
  readonly title: string;
  readonly detail: string;
  readonly opens?: { readonly page: PageId; readonly section?: string };
  readonly keys?: string;
  readonly where?: string;
};

const AGENT: readonly Feature[] = [
  { title: "Memory", detail: "What Perch has learned about you. Read, change or delete any of it", opens: { page: "memory" } },
  { title: "Routines", detail: "Tasks that run on a schedule", opens: { page: "routines" } },
  { title: "Skills and MCP", detail: "Teach it a way of working, or connect it to your other apps", opens: { page: "settings", section: "skills" } },
  { title: "When it asks first", detail: "Ask, Guard or Skip confirmation, and rules for single sites", opens: { page: "settings", section: "permissions" } },
  { title: "Models", detail: "Which AI does which job, and how hard it thinks", opens: { page: "settings", section: "models" } },
];
const PAGE: readonly Feature[] = [
  { title: "Reader view", detail: "Just the article, in large, plain type", keys: "⌃⇧R" },
  { title: "Full-page screenshot", detail: "The whole page, ready to mark up", keys: "⇧⌘2" },
  { title: "Picture in picture", detail: "Keep a video on top while you do something else", keys: "⌃⇧P" },
  { title: "Watch together", detail: "Netflix, YouTube and others, in sync with friends", where: "Tab menu" },
  { title: "Ad blocking, cookie banners and more", detail: "Everything built in, each with its own switch", opens: { page: "settings", section: "builtin" } },
];
const TABS: readonly Feature[] = [
  { title: "Ask from the address bar", detail: "Type a question, then press this instead of Return", keys: "⌘↵" },
  { title: "Spaces", detail: "Separate sets of tabs, for work, school or a trip", keys: "⌃1" },
  { title: "Side by side", detail: "Two tabs in one window", keys: "⌃⌘N" },
  { title: "Hide the toolbar and tabs", detail: "Nothing on screen but the page", keys: "⇧⌘\\" },
  { title: "Sleeping tabs", detail: "Tabs you haven't used for a while give their memory back", opens: { page: "settings", section: "performance" } },
];
const YOURS: readonly Feature[] = [
  { title: "Themes", detail: "Ten looks and six accents, including Sakura", opens: { page: "settings", section: "appearance" } },
  { title: "Import", detail: "Bring things over from another browser", opens: { page: "import" } },
  { title: "Sync", detail: "Bookmarks, history and open tabs on your other computers", opens: { page: "settings", section: "sync" } },
];

function FeatureRow({ f }: { readonly f: Feature }) {
  const api = useApi();
  const act = useAction();
  const { opens } = f;
  if (opens) return <LinkRow title={f.title} detail={f.detail} onClick={() => act(() => api.openPage(opens.page, opens.section, true))} />;
  return <Row title={f.title} detail={f.detail}>{f.keys ? <Keys keys={f.keys} /> : <span class="cap tr-where">{f.where}</span>}</Row>;
}

const rows = (list: readonly Feature[]) => list.map((f) => <FeatureRow key={f.title} f={f} />);

/** Everything Perch does besides what the tour tries, each with the way to it. Pages open in a new tab, so this list stays. */
export function Everything() {
  return (
    <section class="tr-all" aria-labelledby="tr-all-h">
      <h2 id="tr-all-h">Everything else</h2>
      <Group label="The agent"><div class="card">{rows(AGENT)}<AgentsRow /></div></Group>
      <Group label="On any page"><div class="card">{rows(PAGE)}</div></Group>
      <Group label="Tabs and windows"><div class="card">{rows(TABS)}</div></Group>
      <Group label="Yours"><div class="card">{rows(YOURS)}<DefaultBrowserRow /></div></Group>
      <p class="note">Come back to this page from the command bar, or from Settings, under About.</p>
    </section>
  );
}
