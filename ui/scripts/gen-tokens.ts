/**
 * Generates the one token file, src/styles/tokens.css, the theme list, src/theme/names.gen.ts, and
 * the browser's native table, overlay/chrome/browser/perch/theme/perch_tokens.inc, from the theme
 * and accent tables in DESIGN.md. Run `bun run tokens` after changing DESIGN.md.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Theme = {
  name: string;
  dark: boolean;
  canvas: string;
  card: string;
  raised: string;
  ink: string;
  body: string;
  mute: string;
  hair: string;
  hairStrong: string;
  btnBg: string;
  btnFg: string;
};
export type Accent = { name: string; dark: string; light: string };
export type Design = { themes: Theme[]; accents: Accent[]; ok: string; warn: string; danger: { dark: string; light: string } };

/** Hover fills are not in DESIGN.md's table; these come from the approved preview. */
const HOVER: Record<string, number> = { ink: 0.08, graphite: 0.06, dusk: 0.05, paper: 0.04, fog: 0.04, mist: 0.04, sage: 0.04, contrast: 0.1, sakura: 0.04, yozakura: 0.06 };

/**
 * The surface steps above the theme table (aside-parity spec 1): a lifted sidebar (`--side`), filled
 * rows, bubbles and the composer (`--fill`), their hover (`--fill-hover`) and the current list row
 * (`--nav-on`, with the hairline `--nav-ring` DESIGN.md asks for round it, so it never reads as a hovered row). Mixes of the theme's own colours,
 * so every theme and accent keeps working.
 */
export function surfaces(t: Theme): string[] {
  if (t.name === "contrast")
    return [
      "  --side: #000000; --fill: #141414; --fill-hover: #1F1F1F;",
      "  --nav-on: #262626; --nav-ring: var(--hair-strong); --mute-glass: var(--mute);",
      "  --glass-side: #000000; --glass-panel: #000000; --glass-card: #141414; --glass-card-hover: #1F1F1F; --glass-field: #141414; --glass-field-focus: #1F1F1F; --glass-pop: #141414;",
      "  --glass-edge: rgba(255, 255, 255, 0.5); --glass-specular: inset 0 0 0 1px rgba(255, 255, 255, 0.5); --glass-blur: none;",
    ];
  if (!t.dark)
    return [
      "  --side: var(--raised); --fill: #FFFFFF; --fill-hover: color-mix(in srgb, var(--ink) 4%, #FFFFFF);",
      "  --nav-on: color-mix(in srgb, var(--ink) 9%, var(--side)); --nav-ring: var(--hair); --mute-glass: color-mix(in srgb, var(--mute) 48%, var(--ink));",
      "  --glass-side: transparent; --glass-panel: color-mix(in srgb, var(--card) 74%, transparent);",
      "  --glass-card: rgba(255, 255, 255, 0.32); --glass-card-hover: rgba(255, 255, 255, 0.48); --glass-field: rgba(255, 255, 255, 0.38); --glass-field-focus: rgba(255, 255, 255, 0.56); --glass-pop: color-mix(in srgb, var(--card) 84%, transparent);",
      "  --glass-edge: rgba(255, 255, 255, 0.55); --glass-specular: inset 0 1px 0 rgba(255, 255, 255, 0.72), inset 0 0 0 1px rgba(0, 0, 0, 0.10); --glass-blur: blur(28px) saturate(1.6);",
    ];
  return [
    "  --side: color-mix(in srgb, var(--ink) 6%, var(--canvas)); --fill: color-mix(in srgb, var(--ink) 6%, var(--card));",
    "  --fill-hover: color-mix(in srgb, var(--ink) 10%, var(--card));",
    "  --nav-on: color-mix(in srgb, var(--ink) 13%, var(--side)); --nav-ring: var(--hair); --mute-glass: color-mix(in srgb, var(--mute) 46%, var(--ink));",
    "  --glass-side: transparent; --glass-panel: color-mix(in srgb, var(--card) 74%, transparent);",
    "  --glass-card: color-mix(in srgb, color-mix(in srgb, var(--ink) 12%, var(--raised)) 46%, transparent); --glass-card-hover: color-mix(in srgb, color-mix(in srgb, var(--ink) 16%, var(--raised)) 58%, transparent); --glass-field: color-mix(in srgb, color-mix(in srgb, var(--ink) 10%, var(--card)) 42%, transparent); --glass-field-focus: color-mix(in srgb, color-mix(in srgb, var(--ink) 13%, var(--card)) 54%, transparent); --glass-pop: color-mix(in srgb, var(--raised) 86%, transparent);",
    "  --glass-edge: rgba(255, 255, 255, 0.11); --glass-specular: inset 0 1px 0 rgba(255, 255, 255, 0.13), inset 0 0 0 1px rgba(255, 255, 255, 0.10); --glass-blur: blur(28px) saturate(1.55);",
  ];
}

function section(md: string, heading: string): string {
  const start = md.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`DESIGN.md has no "## ${heading}" section`);
  const end = md.indexOf("\n## ", start + 4);
  return md.slice(start, end < 0 ? undefined : end);
}

function table(text: string): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("|") && !/^\|[\s|:-]+\|$/.test(l))
    .map((l) => l.slice(1, -1).split("|").map((c) => c.trim()));
}

const HEX = /`(#[0-9A-Fa-f]{6})`/g;
const hexes = (cell: string) => [...cell.matchAll(HEX)].map((m) => m[1]!.toUpperCase());

/** Perceived brightness of an opaque hex colour, 0 (black) to 1 (white). */
function brightness(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

function rgba(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** A cell such as `#A1A4A5`, "ink at 86%", "white 6%" or "black 12%". */
function colour(cell: string, ink: string): string {
  const hex = hexes(cell)[0];
  if (hex) return hex;
  const m = cell.match(/^(ink at|white|black) (\d+)%$/);
  if (!m) throw new Error(`DESIGN.md: cannot read the colour "${cell}"`);
  const base = m[1] === "ink at" ? ink : m[1] === "white" ? "#FFFFFF" : "#000000";
  return rgba(base, Number(m[2]) / 100);
}

export function parseDesign(md: string): Design {
  const rows = table(section(md, "Themes"));
  const header = rows[0]!.slice(1).map((n) => n.toLowerCase());
  // Row labels are "canvas (tab strip, sidebar)", "hairline", ...: matched without the note.
  const row = (label: string) => {
    const found = rows.find((r) => r[0]!.toLowerCase().replace(/\s*\(.*\)$/, "") === label);
    if (!found) throw new Error(`DESIGN.md: the theme table has no "${label}" row`);
    return found.slice(1);
  };
  const themes = header.map((name, i): Theme => {
    const ink = hexes(row("ink")[i]!)[0]!;
    const [btnBg, btnFg] = hexes(row("primary button")[i]!);
    const canvas = hexes(row("canvas")[i]!)[0]!;
    return {
      name,
      // A theme is dark when its canvas is; Paper and Sakura are the light ones.
      dark: brightness(canvas) < 0.5,
      canvas,
      card: hexes(row("card")[i]!)[0]!,
      raised: hexes(row("elevated")[i]!)[0]!,
      ink,
      body: colour(row("body")[i]!, ink),
      mute: colour(row("mute")[i]!, ink),
      hair: colour(row("hairline")[i]!, ink),
      hairStrong: colour(row("hairline-strong")[i]!, ink),
      btnBg: btnBg!,
      btnFg: btnFg!,
    };
  });
  const accents = table(section(md, "Accents"))
    .slice(1)
    .map((r): Accent => {
      const name = r[0]!.replace(/\s*\(default\)\s*/, "").toLowerCase();
      return { name, dark: hexes(r[1]!)[0]!, light: hexes(r[2]!)[0]! };
    });
  const states = section(md, "Accents");
  const pick = (label: string) => states.match(new RegExp(`${label} \`(#[0-9A-Fa-f]{6})\``))?.[1]?.toUpperCase();
  const dangerLight = states.match(/`(#[0-9A-Fa-f]{6})` on Paper/)?.[1]?.toUpperCase();
  if (!pick("ok") || !pick("warn") || !pick("danger") || !dangerLight) throw new Error("DESIGN.md: state colours are missing");
  return { themes, accents, ok: pick("ok")!, warn: pick("warn")!, danger: { dark: pick("danger")!, light: dangerLight } };
}

export function renderCss(d: Design): string {
  const out = [
    "/* Generated from DESIGN.md by scripts/gen-tokens.ts. Do not edit; run `bun run tokens`. */",
    ":root {",
    '  --sans: "Geist", ui-sans-serif, -apple-system, system-ui, sans-serif;',
    '  --mono: "Geist Mono", ui-monospace, "SF Mono", Menlo, monospace;',
    '  --serif: "Newsreader", Georgia, serif;',
    "  --ease: cubic-bezier(0.2, 0, 0, 1);",
    "  --t-hover: 120ms; --t-menu: 180ms; --t-panel: 240ms;",
    "  --r-control: 8px; --r-panel: 12px; --r-chip: 8px; --r-composer: 20px;",
    `  --ok: ${d.ok}; --warn: ${d.warn};`,
    "}",
  ];
  for (const t of d.themes) {
    out.push(
      `:root[data-theme="${t.name}"] {`,
      `  color-scheme: ${t.dark ? "dark" : "light"};`,
      `  --canvas: ${t.canvas}; --card: ${t.card}; --raised: ${t.raised};`,
      `  --ink: ${t.ink}; --body: ${t.body}; --mute: ${t.mute};`,
      `  --hair: ${t.hair}; --hair-strong: ${t.hairStrong}; --hover: ${rgba(t.dark ? "#FFFFFF" : "#000000", HOVER[t.name] ?? 0.06)};`,
      `  --btn-bg: ${t.btnBg}; --btn-fg: ${t.btnFg};`,
      ...surfaces(t),
      `  --danger: ${t.dark ? d.danger.dark : d.danger.light};`,
      // The danger word on a primary button sits on the opposite theme's fill, so it takes that theme's red.
      `  --btn-danger: ${t.dark ? d.danger.light : d.danger.dark};`,
      "  --pop: none;",
      `  --accent: var(${t.dark ? "--accent-dark" : "--accent-light"});`,
      `  --accent-soft: ${t.dark ? "color-mix(in srgb, var(--accent) 22%, var(--raised))" : "color-mix(in srgb, var(--accent) 10%, transparent)"};`,
      "}",
    );
  }
  for (const a of d.accents) out.push(`:root[data-accent="${a.name}"] { --accent-dark: ${a.dark}; --accent-light: ${a.light}; }`);
  return `${out.join("\n")}\n`;
}

export function renderNames(d: Design): string {
  const themes = d.themes.map((t) => `  { id: "${t.name}", dark: ${t.dark}, canvas: "${t.canvas}" },`).join("\n");
  const accents = d.accents.map((a) => `  { id: "${a.name}", dark: "${a.dark}", light: "${a.light}" },`).join("\n");
  return [
    "// Generated from DESIGN.md by scripts/gen-tokens.ts. Do not edit; run `bun run tokens`.",
    `export const THEMES = [\n${themes}\n] as const;`,
    `export const ACCENTS = [\n${accents}\n] as const;`,
    "",
  ].join("\n");
}

/** "#RRGGBB" or "rgba(r, g, b, a)" as an SkColor literal, 0xAARRGGBB. */
export function skColor(css: string): string {
  const hex = css.match(/^#([0-9A-Fa-f]{6})$/);
  if (hex) return `0xFF${hex[1]!.toUpperCase()}`;
  const m = css.match(/^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/);
  if (!m) throw new Error(`cannot turn "${css}" into an SkColor`);
  const byte = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
  const alpha = Math.round(Number(m[4]) * 255);
  return `0x${byte(alpha)}${byte(Number(m[1]))}${byte(Number(m[2]))}${byte(Number(m[3]))}`;
}

export function renderNative(d: Design): string {
  const themes = d.themes.map((t) =>
    `    {"${t.name}", ${t.dark}, ${skColor(t.canvas)}, ${skColor(t.card)}, ${skColor(t.raised)}, ${skColor(t.ink)}, ${skColor(t.body)}, ${skColor(t.mute)}, ${skColor(t.hair)}, ${skColor(t.hairStrong)}, ${skColor(t.btnBg)}, ${skColor(t.btnFg)}},`,
  );
  const accents = d.accents.map((a) => `    {"${a.name}", ${skColor(a.dark)}, ${skColor(a.light)}},`);
  return [
    "// Generated from DESIGN.md by ui/scripts/gen-tokens.ts. Do not edit; run `bun run tokens` in ui/.",
    "// name, dark, canvas, card, raised, ink, body, mute, hair, hair_strong, button_bg, button_fg",
    "inline constexpr PerchThemeTokens kPerchThemes[] = {",
    ...themes,
    "};",
    "// name, on dark themes, on Paper",
    "inline constexpr PerchAccentTokens kPerchAccents[] = {",
    ...accents,
    "};",
    "",
  ].join("\n");
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const design = parseDesign(readFileSync(join(root, "..", "DESIGN.md"), "utf8"));
  writeFileSync(join(root, "src", "styles", "tokens.css"), renderCss(design));
  writeFileSync(join(root, "src", "theme", "names.gen.ts"), renderNames(design));
  writeFileSync(join(root, "..", "overlay", "chrome", "browser", "perch", "theme", "perch_tokens.inc"), renderNative(design));
  process.stdout.write(`tokens: ${design.themes.length} themes, ${design.accents.length} accents\n`);
}
