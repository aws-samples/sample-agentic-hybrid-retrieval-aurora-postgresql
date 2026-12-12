// @vitest-environment node
import { readFile, readdir } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * The stylesheets speak one color vocabulary, and this holds them to it.
 *
 * Before the 2026-09-05 pass, the two sheets drew the same hairline in
 * thirteen hex values, the same paper in five, and carried a second `:root`
 * of `--mosaic-*` tokens that shadowed the palette with values a few units
 * off. Two ink tokens shared one value, and one referenced token was defined
 * nowhere. None of that is visible in a diff, so the checks live here, as
 * functions over the sheet text with a fixture that proves each one can fail.
 */
const SHEETS = [
  "styles.css",
  "ask-mosaic-panel.css",
  "catalog-cards.css",
  "shared-states.css",
  "shop-storefront.css",
  "labs-agentic.css",
  "commerce.css",
  "surfaces.css",
  "surfaces-labs-shell.css",
  "surfaces-hnsw.css",
  "surfaces-playground.css",
  "shop-editorial.css",
  "alex-room.css",
  "inspector.css",
  "playground-page.css",
  "world.css",
  "ask-mosaic.css",
  "inspection-editorial.css",
] as const;

/** Custom properties components set with inline style; the sheets only read them. */
const SET_FROM_COMPONENTS = new Set(["--low", "--high", "--sweep"]);

/**
 * Raw hex literals standing outside the palette and theme blocks. The
 * 2026-09-28 light and dark pass mapped the last 242 onto tokens, because a
 * literal cannot follow the theme. A ratchet at zero: a new literal fails with
 * the line it landed on, and the fix is a token from `:root`, or a new role
 * there (with its dark value) when none fits.
 */
const HEX_LITERAL_CEILING = 0;

const HEX = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
const TOKEN_DEFINITION = /^\s*(--[a-z0-9-]+):\s*(.+?);/;

type Sheet = { name: string; text: string };

async function readSheets(): Promise<Sheet[]> {
  return Promise.all(
    SHEETS.map(async (name) => ({
      name,
      text: await readFile(new URL(name, import.meta.url), "utf8"),
    })),
  );
}

/** The palette block: the first `:root { ... }` of the first sheet. */
function paletteBlock(sheets: Sheet[]): string {
  const match = /^:root \{[^]*?^\}/m.exec(sheets[0].text);
  if (!match) throw new Error(`${sheets[0].name} has no :root block`);
  return match[0];
}

function definitions(text: string): Array<{ name: string; value: string; line: number }> {
  return text.split("\n").flatMap((line, index) => {
    const match = TOKEN_DEFINITION.exec(line);
    return match ? [{ name: match[1], value: match[2].trim(), line: index + 1 }] : [];
  });
}

export function undefinedReferences(sheets: Sheet[], allowed = SET_FROM_COMPONENTS): string[] {
  const all = sheets.map((sheet) => sheet.text).join("\n");
  const defined = new Set(definitions(all).map((definition) => definition.name));
  const referenced = new Set([...all.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]));
  return [...referenced].filter((name) => !defined.has(name) && !allowed.has(name)).sort();
}

export function duplicatePaletteValues(sheets: Sheet[]): Record<string, string[]> {
  const byValue = new Map<string, string[]>();
  for (const { name, value } of definitions(paletteBlock(sheets))) {
    if (!/^#[0-9a-fA-F]{3,8}$/.test(value)) continue;
    const names = byValue.get(value.toLowerCase()) ?? [];
    names.push(name);
    byValue.set(value.toLowerCase(), names);
  }
  return Object.fromEntries([...byValue].filter(([, names]) => names.length > 1));
}

/** Hex-valued definitions outside the palette block that are not overrides of a palette token. */
export function strayPalettes(sheets: Sheet[]): string[] {
  const palette = new Set(definitions(paletteBlock(sheets)).map((definition) => definition.name));
  const block = paletteBlock(sheets);
  return sheets.flatMap(({ name, text }) =>
    definitions(name === sheets[0].name ? text.replace(block, "") : text)
      .filter((definition) => /^#/.test(definition.value) && !palette.has(definition.name))
      .map((definition) => `${name}:${definition.line} ${definition.name}: ${definition.value}`),
  );
}

export function hexLiterals(sheets: Sheet[]): string[] {
  return sheets.flatMap(({ name, text }) =>
    text.split("\n").flatMap((line, index) => {
      // Token definitions are where hex belongs; masks and data URLs are not colors.
      if (TOKEN_DEFINITION.test(line) && /:\s*#/.test(line)) return [];
      if (line.includes("mask") || line.includes("url(")) return [];
      return [...line.matchAll(HEX)].map((m) => `${name}:${index + 1} ${m[0]} in ${line.trim()}`);
    }),
  );
}

/**
 * Font sizes below the 12px floor the design record sets for micro text.
 *
 * Measured 2026-09-09: 212 declarations across the five sheets sat under that
 * floor, 98 of them at 10px, and the two worst carriers were the sitewide
 * `.eyebrow` primitive at 11px and Shop's per-card retrieval breakdown at
 * 10.5px, repeated on every card. A ratchet like the hex one: lower it when a
 * pass raises more, never raise it. A new sub-floor size fails with the line
 * it landed on, and the fix is a size from the documented scale.
 *
 * 2026-10-25: every size below 18px was rounded to a whole pixel and 10px raised to
 * 11px, leaving 132 declarations under the floor, all at 11px.
 */
const SMALL_TYPE_CEILING = 132;

const SMALL_TYPE = /font-size:\s*((?:[0-9]|1[01])(?:\.[0-9]+)?)px/g;

/**
 * Font sizes between whole pixels. On 2026-10-25 the sheets held sixteen sizes under
 * 18px, eight of them half pixels from 10.5 to 16.5; rounding them left seven steps,
 * 11px to 17px. A half-pixel size splits one role across two values and renders
 * softer on a standard-density screen.
 */
const HALF_PIXEL_TYPE = /font(?:-size)?:[^;]*?[^0-9.](\d+\.\d+)px/g;

export function halfPixelType(sheets: Sheet[]): string[] {
  return sheets.flatMap(({ name, text }) =>
    text.split("\n").flatMap((line, index) =>
      [...line.matchAll(HALF_PIXEL_TYPE)].map((m) => `${name}:${index + 1} ${m[1]}px in ${line.trim()}`),
    ),
  );
}

export function smallTypeLiterals(sheets: Sheet[]): string[] {
  return sheets.flatMap(({ name, text }) =>
    text.split("\n").flatMap((line, index) =>
      [...line.matchAll(SMALL_TYPE)].map((m) => `${name}:${index + 1} ${m[1]}px in ${line.trim()}`),
    ),
  );
}

/**
 * Grid containers whose track must stay pinned, and why each one is here.
 *
 * A `width`-constrained grid container does *not* constrain its implicit track:
 * an `auto` track sizes to its widest item's max-content and overflows the box
 * silently. Measured on 2026-09-06: `.discover-hero-content` is 795px wide, but
 * `.discover-hero-prompts` inside it is a wrapping flex row whose max-content is
 * all three lab queries on one unwrapped line, which sized the track to 1494px.
 * Every sibling declaring `width: 100%` inherited it, so the Discover search
 * pill rendered at 1494px and ran across the hero photograph. Alex's profile
 * now sits in Shop's landing as `.shop-alex-studio`, whose room footer is a
 * wrapping flex row of the same kind, and the pin moved with it.
 *
 * A general "grid plus width needs a track" rule was tried and rejected: it
 * flags 46 blocks, nearly all fixed-size icons and buttons where an implicit
 * track is harmless. This is a pin on the containers that actually hold a
 * full-width child, not a lint.
 */
const PINNED_GRID_TRACKS = [".shop-alex-studio"] as const;

/** Pinned containers that have lost their explicit `grid-template-columns`. */
export function unpinnedGridTracks(sheets: Sheet[]): string[] {
  const text = sheets.map((sheet) => sheet.text).join("\n");
  return PINNED_GRID_TRACKS.filter((selector) => {
    const block = new RegExp(
      `^\\${selector} \\{([^]*?)^\\}`,
      "m",
    ).exec(text);
    // A block layout has no implicit grid track. Pin that replacement explicitly
    // so removing the selector or reintroducing an unbounded grid still fails.
    return !block || (!/display:\s*block;/.test(block[1]) && !/grid-template-columns:/.test(block[1]));
  });
}

/**
 * Quotes shown as the evidence for a value, which must wrap rather than clip. Measured on
 * 2026-11-15: on one line, Shop's receipt cut the ViewSonic's "90W charging over one cable"
 * after "90W charging" in a 960px window and before "90W" at 1024px, so the quote no longer
 * showed what it was there to prove.
 */
const WRAPPED_EVIDENCE = [".receipt-states q"] as const;
/** The lines an evidence quote keeps: three hold any quote that starts near its figure. */
const EVIDENCE_LINES = 3;

/** The bodies of every rule whose selector list ends in `selector`, in any sheet or query. */
function rulesFor(selector: string, text: string): string[] {
  const uncommented = text.replace(/\/\*[^]*?\*\//g, "");
  return [...uncommented.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors.split(",").some((one) => one.trim().endsWith(selector)))
    .map(([, , body]) => body);
}

/** Why one rule body cuts an evidence quote short, or null when it lets it wrap. */
function clipsEvidence(body: string): string | null {
  if (/white-space:\s*nowrap/.test(body)) return "white-space: nowrap";
  const clamp = /(?:^|[\s;])(?:-webkit-)?line-clamp:\s*(\d+)/.exec(body);
  if (clamp && Number(clamp[1]) < EVIDENCE_LINES) return `line-clamp: ${clamp[1]}`;
  if (/(?:^|[\s;])(?:max-)?height:/.test(body)) return "a fixed height";
  return null;
}

/**
 * Evidence quotes that are gone, or that some rule, later or more specific ones included,
 * holds to fewer than three lines. CSS text cannot tell which of two equal rules wins, so
 * every rule that reaches the quote must let it wrap.
 */
export function clippedEvidenceQuotes(sheets: Sheet[]): string[] {
  const text = sheets.map((sheet) => sheet.text).join("\n");
  return WRAPPED_EVIDENCE.filter((selector) => {
    const bodies = rulesFor(selector, text);
    return bodies.length === 0 || bodies.some((body) => clipsEvidence(body) !== null);
  });
}

describe("stylesheet vocabulary", () => {
  it("lets a quote shown as evidence wrap instead of clipping it to one line", async () => {
    expect(clippedEvidenceQuotes(await readSheets())).toEqual([]);
  });

  it("references only custom properties that something defines", async () => {
    expect(undefinedReferences(await readSheets())).toEqual([]);
  });

  it("gives every palette token a distinct value, aliasing through var() instead", async () => {
    expect(duplicatePaletteValues(await readSheets())).toEqual({});
  });

  it("declares the palette once; other sheets may only override a palette token", async () => {
    expect(strayPalettes(await readSheets())).toEqual([]);
  });

  it("holds the ratchet on raw hex literals outside the palette block", async () => {
    const literals = hexLiterals(await readSheets());
    expect(
      literals.length,
      `raw hex literals rose past ${HEX_LITERAL_CEILING}; the newest look like:\n` +
        literals.slice(-5).join("\n"),
    ).toBeLessThanOrEqual(HEX_LITERAL_CEILING);
  });

  it("holds the ratchet on font sizes below the 12px floor", async () => {
    const allNames = (await readdir(new URL(".", import.meta.url))).filter(name => name.endsWith(".css"));
    const allSheets = await Promise.all(allNames.map(async name => ({ name, text: await readFile(new URL(name, import.meta.url), "utf8") })));
    expect(allSheets.length).toBeGreaterThanOrEqual(14);
    const literals = smallTypeLiterals(allSheets);
    expect(
      literals.length,
      `sub-12px font sizes rose past ${SMALL_TYPE_CEILING}; the newest look like:\n` +
        literals.slice(-5).join("\n"),
    ).toBeLessThanOrEqual(SMALL_TYPE_CEILING);
    expect(halfPixelType(allSheets)).toEqual([]);
  });

  it("keeps a width-constrained grid container from inheriting a child's max-content", async () => {
    expect(unpinnedGridTracks(await readSheets())).toEqual([]);
  });

  it("can fail: each check reports the defect it exists for", () => {
    // The falsifier. A guard that cannot go red is a comment, not a gate.
    const sheets: Sheet[] = [
      {
        name: "styles.css",
        text: [
          ":root {",
          "  --ink: #171514;",
          "  --ink-soft: #5f5955;",
          "  --ink-faint: #5f5955;",
          "  --focus: var(--ink);",
          "}",
          ".a { color: var(--ink-muted); border: 1px solid #ded6ca; }",
          ".b { mask-image: linear-gradient(#000, transparent); }",
        ].join("\n"),
      },
      {
        name: "surfaces.css",
        text: [":root {", "  --mosaic-line: #ddd8cf;", "  --ink: #000000;", "}"].join("\n"),
      },
    ];
    expect(undefinedReferences(sheets)).toEqual(["--ink-muted"]);
    expect(duplicatePaletteValues(sheets)).toEqual({ "#5f5955": ["--ink-soft", "--ink-faint"] });
    expect(strayPalettes(sheets)).toEqual(["surfaces.css:2 --mosaic-line: #ddd8cf"]);
    // The mask line is exempt; the hairline literal is the one caught.
    expect(hexLiterals(sheets)).toEqual([
      "styles.css:7 #ded6ca in .a { color: var(--ink-muted); border: 1px solid #ded6ca; }",
    ]);
    // 12px is the floor, not a violation; three digits are not small.
    expect(
      smallTypeLiterals([
        { name: "surfaces.css", text: ".c { font-size: 10.5px; }\n.d { font-size: 12px; }\n.e { font-size: 100px; }" },
      ]),
    ).toEqual(["surfaces.css:1 10.5px in .c { font-size: 10.5px; }"]);
    // A half pixel in either declaration is caught; a unitless line height is not a size.
    expect(
      halfPixelType([
        { name: "surfaces.css", text: ".c { font: 500 13.5px/1.45 var(--sans); }\n.d { font-size: 12.5px; }\n.e { font: 600 22px/1.2 var(--sans); }" },
      ]),
    ).toEqual([
      "surfaces.css:1 13.5px in .c { font: 500 13.5px/1.45 var(--sans); }",
      "surfaces.css:2 12.5px in .d { font-size: 12.5px; }",
    ]);
    // The hero column as it stood before 2026-09-06: width-constrained, grid,
    // and no track of its own, which is exactly what let the prompts row size it.
    const unpinned: Sheet[] = [
      {
        name: "surfaces.css",
        text: [
          ".shop-alex-studio {",
          "  display: grid;",
          "  width: min(100%, max(46%, 560px));",
          "  justify-items: start;",
          "}",
        ].join("\n"),
      },
    ];
    expect(unpinnedGridTracks(unpinned)).toEqual([".shop-alex-studio"]);
    expect(unpinnedGridTracks([{ name: "shop-editorial.css", text: ".shop-alex-studio {\n  display: block;\n}" }])).toEqual([]);
    expect(unpinnedGridTracks([{ name: "unrelated.css", text: ".other { display: block; }" }])).toEqual([".shop-alex-studio"]);
    // The receipt quote as it stood before 2026-11-15, held to one line, is caught; so is
    // a sheet that drops the rule.
    const oneLine = ".receipt-states q {\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}";
    expect(clippedEvidenceQuotes([{ name: "world.css", text: oneLine }])).toEqual([".receipt-states q"]);
    expect(clippedEvidenceQuotes([{ name: "world.css", text: ".other { color: red; }" }])).toEqual([".receipt-states q"]);
    expect(clippedEvidenceQuotes([{ name: "world.css", text: ".receipt-states q {\n  -webkit-line-clamp: 3;\n}" }])).toEqual([]);
    // A clamp to one line clips as nowrap did, and a later or more specific rule, or one
    // inside a media query, undoes the wrapping rule above it.
    const wrapping = ".receipt-states q {\n  -webkit-line-clamp: 3;\n}";
    const undone = [
      ".receipt-states q {\n  -webkit-line-clamp: 1;\n}",
      `${wrapping}\n.receipt-states q { line-clamp: 2; }`,
      `${wrapping}\n.product-receipt-card .receipt-states q {\n  white-space: nowrap;\n}`,
      `${wrapping}\n@media (max-width: 1100px) {\n  .receipt-states q { white-space: nowrap; }\n}`,
      `${wrapping}\n.other, .receipt-states q { max-height: 1.2em; }`,
    ];
    for (const text of undone) {
      expect(clippedEvidenceQuotes([{ name: "world.css", text }]), text).toEqual([".receipt-states q"]);
    }
    expect(clippedEvidenceQuotes([{ name: "world.css", text: `/* { white-space: nowrap } */\n${wrapping}` }])).toEqual([]);
    expect(clippedEvidenceQuotes([{ name: "world.css", text: `${wrapping}\n.receipt-states q::before { white-space: nowrap; }` }])).toEqual([]);
  });
});
