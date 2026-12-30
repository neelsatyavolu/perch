import { useState } from "preact/hooks";
import type { AgentSetup } from "../api";
import { useAction, useApi, useLoad } from "./frame";
import { Icon, Plug } from "./icons";
import { Row } from "./Row";

/** "Codex", "Claude Code and Codex", "Claude Code, Claude Desktop and Codex". */
function names(list: readonly string[]): string {
  return list.length < 2 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

/**
 * Lets the coding agents on this Mac use Perch, in one row. It shows nothing when there are none:
 * setup and the tour offer it only to people it's for.
 */
export function AgentsRow() {
  const api = useApi();
  const act = useAction();
  const setup = useLoad((a) => a.getAgentSetup());
  const [busy, setBusy] = useState(false);
  const found = setup.data?.agents.filter((a) => a.found) ?? [];
  if (!setup.data || found.length === 0) return null;

  const ready = (s: AgentSetup) => s.command.installed && s.agents.every((a) => !a.found || a.installed);
  const done = ready(setup.data);
  const failed = found.filter((a) => a.error);
  const connect = async () => {
    setBusy(true);
    const next = await act(() => api.connectAgents());
    setBusy(false);
    if (next) setup.set(next);
  };
  const detail = failed.length > 0
    ? failed.map((a) => `${a.name}: ${a.error}`).join(" ")
    : done
      ? "Quit and reopen each one, then ask it to use Perch."
      : "They can then work in this browser, signed in as you. Also adds the perch command to your terminal.";
  return (
    <Row id="agents" icon={<span class="tile" aria-hidden="true"><Icon of={Plug} /></span>} title={`Use Perch from ${names(found.map((a) => a.name))}`} detail={detail}>
      {done && failed.length === 0
        ? <span class="status ok"><span class="dotc" />Connected</span>
        : <button type="button" class="btn" disabled={busy} onClick={connect}>{busy ? "Connecting…" : failed.length > 0 ? "Try again" : "Connect"}</button>}
    </Row>
  );
}
