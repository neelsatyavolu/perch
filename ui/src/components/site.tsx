/** A site as the chat shows it: its host, and its icon or the first letter of its name. */

import type { TabInfo } from "../api/types";

/** The host of a web address without "www.", or "" for anything else. */
export function webHost(url: string | undefined): string {
  try {
    const u = new URL(url ?? "");
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname.replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}

/** The icon is only known for the page the user sent the message from; other sites get their letter. */
export function SiteIcon({ site, page }: { site: string; page?: TabInfo | null }) {
  if (page?.favicon && webHost(page.url) === site) return <img class="fav" src={page.favicon} alt="" />;
  return (
    <span class="fav" aria-hidden="true">
      {(site || "?").charAt(0).toUpperCase()}
    </span>
  );
}
