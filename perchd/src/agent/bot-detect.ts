/**
 * Detects anti-bot challenges, WAF blocks, CAPTCHAs, and hard login walls from page metadata and
 * snapshot text so the agent pivots immediately instead of burning turns or fabricating facts.
 */

export type BotBlock = { vendor: string; kind: "captcha" | "waf" | "login-wall" };

const TITLE_PATTERNS: readonly { vendor: string; kind: BotBlock["kind"]; re: RegExp }[] = [
  { vendor: "Cloudflare", kind: "waf", re: /^(just a moment|attention required|checking your browser)\b/i },
  { vendor: "DataDome", kind: "captcha", re: /datadome|captcha-delivery/i },
  { vendor: "Akamai", kind: "waf", re: /^access denied$/i },
  { vendor: "PerimeterX", kind: "captcha", re: /human verification|press & hold|px-captcha/i },
  { vendor: "AWS WAF", kind: "captcha", re: /human verification|bot check/i },
];

const BODY_PATTERNS: readonly { vendor: string; kind: BotBlock["kind"]; re: RegExp }[] = [
  { vendor: "Cloudflare", kind: "waf", re: /verify you are human|checking if the site connection is secure|cloudflare ray id|cf-turnstile/i },
  { vendor: "DataDome", kind: "captcha", re: /datadome|geo\.captcha-delivery\.com|slide right to complete the puzzle/i },
  { vendor: "Akamai", kind: "waf", re: /you don't have permission to access .* on this server|reference #\d+\.[0-9a-f]+\./i },
  { vendor: "PerimeterX", kind: "captcha", re: /press and hold to confirm you are a human|perimeterx/i },
  { vendor: "CAPTCHA", kind: "captcha", re: /i'm not a robot|unusual traffic from your computer network|complete the security check to access|bot or not\?/i },
];

/** Returns a detected block only when the page is small/interstitial (avoids false positives on full articles mentioning Cloudflare). */
export function detectBotBlock(opts: { url: string; title: string; snapshot: string; status?: number }): BotBlock | null {
  const title = opts.title.trim();
  const snap = opts.snapshot;
  const compactPage = snap.length < 3_500;

  if (opts.status === 403 || opts.status === 429 || opts.status === 503 || compactPage) {
    for (const p of TITLE_PATTERNS) {
      if (p.re.test(title)) return { vendor: p.vendor, kind: p.kind };
    }
  }
  if (compactPage) {
    for (const p of BODY_PATTERNS) {
      if (p.re.test(snap)) return { vendor: p.vendor, kind: p.kind };
    }
  }
  return null;
}

export function botBlockAdvisory(block: BotBlock): string {
  return `[Blocked by ${block.vendor} ${block.kind === "captcha" ? "CAPTCHA / bot check" : "bot protection"}. Never solve CAPTCHAs, never fabricate numbers from memory, and never cite a URL you couldn't open. Pivot immediately: use another reputable source, a web search, or an API endpoint that actually returns the requested metric — or stop and ask the user if this exact site is required.]`;
}
