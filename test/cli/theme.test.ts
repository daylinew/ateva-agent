import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Theme } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { syncAtevaThemes } from "../../src/cli/ui/theme.js";

const BG_KEYS = [
  "selectedBg",
  "userMessageBg",
  "customMessageBg",
  "toolPendingBg",
  "toolSuccessBg",
  "toolErrorBg",
] as const;

let themesDir: string;

beforeAll(() => {
  themesDir = mkdtempSync(join(tmpdir(), "ateva-themes-"));
  syncAtevaThemes(themesDir);
});

afterAll(() => {
  rmSync(themesDir, { recursive: true, force: true });
});

function loadGeneratedTheme(name: string, mode: "256color" | "truecolor"): Theme {
  const raw = JSON.parse(readFileSync(join(themesDir, `${name}.json`), "utf8")) as {
    vars: Record<string, string>;
    colors: Record<string, string>;
  };
  const resolve = (value: string): string => {
    let current = value;
    while (!current.startsWith("#")) current = raw.vars[current]!;
    return current;
  };
  const fg: Record<string, string> = {};
  const bg: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.colors)) {
    fg[key] = resolve(value);
    if ((BG_KEYS as readonly string[]).includes(key)) bg[key] = resolve(value);
  }
  return new Theme(fg, bg, mode);
}

function paletteIndex(theme: Theme, key: (typeof BG_KEYS)[number]): number {
  const match = theme.getBgAnsi(key).match(/48;5;(\d+)/u);
  expect(match, `expected a 256-color background for ${key}`).not.toBeNull();
  return Number(match![1]);
}

describe("ATEVA themes in 256-color terminals", () => {
  it("dark tool card backgrounds quantize to a neutral gray", () => {
    const theme = loadGeneratedTheme("ateva-dark", "256color");
    expect(paletteIndex(theme, "toolPendingBg")).toBe(235);
    expect(paletteIndex(theme, "toolSuccessBg")).toBe(235);
    expect(paletteIndex(theme, "toolErrorBg")).toBe(235);
  });

  it("dark accent backgrounds quantize to the brand teal", () => {
    const theme = loadGeneratedTheme("ateva-dark", "256color");
    expect(paletteIndex(theme, "selectedBg")).toBe(23);
    expect(paletteIndex(theme, "userMessageBg")).toBe(23);
    expect(paletteIndex(theme, "customMessageBg")).toBe(23);
  });

  it("light card backgrounds quantize to pale grays", () => {
    const theme = loadGeneratedTheme("ateva-light", "256color");
    for (const key of BG_KEYS) {
      expect(paletteIndex(theme, key), key).toBeGreaterThanOrEqual(253);
    }
  });

  it("truecolor mode keeps exact hex values", () => {
    const theme = loadGeneratedTheme("ateva-dark", "truecolor");
    expect(theme.getBgAnsi("toolSuccessBg")).toBe("\x1b[48;2;33;40;32m");
    expect(theme.getBgAnsi("toolErrorBg")).toBe("\x1b[48;2;42;34;34m");
  });
});
