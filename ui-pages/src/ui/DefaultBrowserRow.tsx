import { useEffect, useState } from "preact/hooks";
import { useAction, useApi, useLoad } from "./frame";
import { Globe, Icon } from "./icons";
import { Row } from "./Row";

const CHECK_MS = 1500;
/** How long to keep asking after the click; macOS's question can sit there for a while. */
const CHECK_FOR_MS = 60_000;

/** Makes Perch the default browser. macOS asks the person itself and never says what they chose, so this asks again until it's so. */
export function DefaultBrowserRow() {
  const api = useApi();
  const act = useAction();
  const status = useLoad((a) => a.getDefaultBrowser());
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const isDefault = status.data?.isDefault ?? false;
  useEffect(() => {
    if (askedAt === null || isDefault) return;
    const timer = setInterval(async () => {
      if (Date.now() - askedAt > CHECK_FOR_MS) return setAskedAt(null);
      const now = await api.getDefaultBrowser().catch(() => null);
      if (now?.isDefault) status.set(now);
    }, CHECK_MS);
    return () => clearInterval(timer);
  }, [askedAt, isDefault]);

  if (!status.data) return null;
  return (
    <Row id="default-browser" icon={<span class="tile" aria-hidden="true"><Icon of={Globe} /></span>} title="Make Perch your default browser"
      detail={isDefault ? "Links from your other apps open here." : "Links from your other apps open here. macOS asks you to confirm."}>
      {isDefault
        ? <span class="status ok"><span class="dotc" />Default</span>
        : <button type="button" class="btn" onClick={async () => { if (await act(() => api.setDefaultBrowser().then(() => true))) setAskedAt(Date.now()); }}>Make default</button>}
    </Row>
  );
}
