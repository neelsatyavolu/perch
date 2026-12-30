import { Fragment } from "preact";
import { useState } from "preact/hooks";
import type { Provider } from "../../api";
import { AgentsRow } from "../../ui/AgentsRow";
import { Dialog } from "../../ui/Dialog";
import { useAction, useApi, useLoad } from "../../ui/frame";
import { Icon, KeyRound, Plus } from "../../ui/icons";
import { PasteCode } from "../../ui/PasteCode";
import { ProviderMark } from "../../ui/ProviderMark";
import { Row } from "../../ui/Row";
import { SignInButton } from "../../ui/SignInButton";
import { Switch } from "../../ui/Switch";
import { ConnectDialog } from "../settings/ConnectDialog";
import { OnePasswordGroup } from "../settings/OnePassword";

/** 1Password, when it's on this Mac: a switch for one account, or the full panel when there is something to choose or fix. */
function OnePasswordRow() {
  const api = useApi();
  const act = useAction();
  const op = useLoad((a) => a.getOnePassword());
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const s = op.data;
  if (!s?.installed) return null;
  const on = s.chosen.length > 0;
  const only = s.accounts.length === 1 && !s.problem ? s.accounts[0]! : null;
  const turn = async (next: boolean) => {
    setBusy(true);
    const r = await act(() => api.setOnePassword(next && only ? [{ account: only.id, vaults: null }] : []));
    setBusy(false);
    if (r) op.set(r);
  };
  return (
    <>
      <Row id="setup-1password" icon={<span class="tile" aria-hidden="true"><Icon of={KeyRound} /></span>} title="Sign in with 1Password"
        detail="Perch fills in your logins when a task needs them. The AI never sees them.">
        {only
          ? <Switch label="Sign in with 1Password" describedBy="setup-1password-d" checked={on} disabled={busy} onChange={turn} />
          : <>{on && <span class="status ok"><span class="dotc" />On</span>}<button type="button" class="btn" aria-label={on ? "Change 1Password" : "Set up 1Password"} onClick={() => setOpen(true)}>{on ? "Change" : "Set up"}</button></>}
      </Row>
      <Dialog open={open} title="1Password" onClose={() => { setOpen(false); op.reload(); }}
        footer={<button type="button" class="btn primary" onClick={() => { setOpen(false); op.reload(); }}>Done</button>}>
        <div class="wl-dialog"><OnePasswordGroup /></div>
      </Dialog>
    </>
  );
}

function ProviderRow({ p, onChange, onKey }: { readonly p: Provider; readonly onChange: (p: Provider) => void; readonly onKey: (p: Provider) => void }) {
  // Claude's sign-in page can show a code to paste back here.
  const [awaiting, setAwaiting] = useState(false);
  return (
    <>
      <Row id={`prov-${p.id}`} icon={<ProviderMark id={p.id} />} title={p.name} detail={p.state === "error" && p.message ? p.message : p.detail}>
        {p.state === "connected"
          ? <span class="status ok"><span class="dotc" />Connected{p.account ? ` · ${p.account}` : ""}</span>
          : p.kind === "subscription"
            ? <SignInButton provider={p} onDone={onChange} onCode={() => setAwaiting(true)} />
            : <button type="button" class="btn" aria-label={p.kind === "local" ? `Connect ${p.name}` : `Add key for ${p.name}`} onClick={() => onKey(p)}>{p.kind === "local" ? "Connect" : "Add key"}</button>}
      </Row>
      {awaiting && p.state !== "connected" && (
        <PasteCode provider={p} onCancel={() => setAwaiting(false)} onDone={(r) => {
          setAwaiting(false);
          onChange(r);
        }} />
      )}
    </>
  );
}

/** Step 2: a plan, a key or a local model for the agent, or none for now. */
export function ConnectStep({ providers, canChat, onChange }: { readonly providers: readonly Provider[]; /** Whether what's here can run the side chat. */ readonly canChat: boolean; readonly onChange: (p: Provider) => void }) {
  const [more, setMore] = useState(false);
  const [adding, setAdding] = useState<Provider | null>(null);
  // Claude Code is offered only where it's installed; it can't be signed in to from here otherwise.
  const plans = providers.filter((p) => p.kind === "subscription" && p.state !== "not-installed");
  const others = providers.filter((p) => p.kind !== "subscription");
  const connected = providers.filter((p) => p.state === "connected");
  const shown = more ? others : others.filter((p) => p.state === "connected");
  return (
    <>
      <div class="card">
        {[...plans, ...shown].map((p) => <Fragment key={p.id}><ProviderRow p={p} onChange={onChange} onKey={setAdding} /></Fragment>)}
        {!more && others.length > shown.length && (
          <button type="button" class="more-row" onClick={() => {
            setMore(true);
            // The button goes away, so focus moves to the first row it revealed.
            requestAnimationFrame(() => document.querySelector<HTMLElement>(`#prov-${others[0]!.id} button`)?.focus());
          }}><Icon of={Plus} />Use an API key or a model on this Mac</button>
        )}
      </div>
      {connected.length > 0 && connected.every((p) => p.id === "claude-code") && (
        <p class="note">Claude Code can chat and do tasks. Memory and routines need one of the others too.</p>
      )}
      {connected.length > 0 && !canChat && (
        <p class="note">None of these models can use Perch’s tools, so chats and tasks need another one.</p>
      )}
      <div class="card wl-also">
        <OnePasswordRow />
        <AgentsRow />
      </div>
      <ConnectDialog provider={adding} onClose={() => setAdding(null)} onDone={(p) => {
        setAdding(null);
        onChange(p);
      }} />
    </>
  );
}
