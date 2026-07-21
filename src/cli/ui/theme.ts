import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * ATEVA branded themes for the interactive TUI.
 *
 * The JSON files are synced into the pi runtime `themes/` directory on
 * startup so the stock theme loader (and `/theme` selector) can discover
 * them. `ateva-light/ateva-dark` is applied as the default theme setting
 * for fresh installations; explicit user choices are never overridden.
 */

export const ATEVA_DARK_THEME_NAME = "ateva-dark";
export const ATEVA_LIGHT_THEME_NAME = "ateva-light";

/** pi "auto" theme setting: light theme first, dark theme second. */
export const ATEVA_AUTO_THEME_SETTING = `${ATEVA_LIGHT_THEME_NAME}/${ATEVA_DARK_THEME_NAME}`;

interface AtevaThemeDefinition {
  name: string;
  vars: Record<string, string>;
  colors: Record<string, string>;
  export: Record<string, string>;
}

const ATEVA_DARK_THEME: AtevaThemeDefinition = {
  name: ATEVA_DARK_THEME_NAME,
  vars: {
    brand: "#43C6DB",
    ink: "#D9E4E9",
    gray: "#8CA3AC",
    dimGray: "#5E747D",
    lineGray: "#33474F",
    deepGray: "#24333A",
    amber: "#E8A838",
    userAmber: "#FFCB6B",
  },
  colors: {
    accent: "brand",
    border: "lineGray",
    borderAccent: "brand",
    borderMuted: "deepGray",
    success: "#46C184",
    error: "#E55B5B",
    warning: "amber",
    muted: "gray",
    dim: "dimGray",
    text: "ink",
    thinkingText: "gray",

    selectedBg: "#17323C",
    userMessageBg: "#14313B",
    userMessageText: "userAmber",
    customMessageBg: "#17323A",
    customMessageText: "ink",
    customMessageLabel: "#B794E6",
    toolPendingBg: "#21262A",
    toolSuccessBg: "#212820",
    toolErrorBg: "#2A2222",
    toolTitle: "ink",
    toolOutput: "gray",

    mdHeading: "#F2C14E",
    mdLink: "brand",
    mdLinkUrl: "dimGray",
    mdCode: "brand",
    mdCodeBlock: "#9AD1A7",
    mdCodeBlockBorder: "lineGray",
    mdQuote: "gray",
    mdQuoteBorder: "lineGray",
    mdHr: "dimGray",
    mdListBullet: "brand",

    toolDiffAdded: "#46C184",
    toolDiffRemoved: "#E55B5B",
    toolDiffContext: "dimGray",

    syntaxComment: "#7F8C98",
    syntaxKeyword: "#C678DD",
    syntaxFunction: "#61AFEF",
    syntaxVariable: "#E06C75",
    syntaxString: "#98C379",
    syntaxNumber: "#D19A66",
    syntaxType: "#E5C07B",
    syntaxOperator: "#56B6C2",
    syntaxPunctuation: "#ABB2BF",

    thinkingOff: "deepGray",
    thinkingMinimal: "#5E747D",
    thinkingLow: "#4E8CA3",
    thinkingMedium: "#43A5C0",
    thinkingHigh: "#5FB8D9",
    thinkingXhigh: "#9B8AE0",
    thinkingMax: "#D183E8",

    bashMode: "#46C184",
  },
  export: {
    pageBg: "#10181C",
    cardBg: "#162228",
    infoBg: "#2E2A1A",
  },
};

const ATEVA_LIGHT_THEME: AtevaThemeDefinition = {
  name: ATEVA_LIGHT_THEME_NAME,
  vars: {
    brand: "#0E7C8F",
    ink: "#22333A",
    gray: "#5A737D",
    dimGray: "#8299A2",
    lineGray: "#B9CDD4",
    softGray: "#D9E5E9",
    amber: "#B07208",
    userAmber: "#9A5B00",
  },
  colors: {
    accent: "brand",
    border: "lineGray",
    borderAccent: "brand",
    borderMuted: "softGray",
    success: "#14803C",
    error: "#C23838",
    warning: "amber",
    muted: "gray",
    dim: "dimGray",
    text: "ink",
    thinkingText: "gray",

    selectedBg: "#DFE5E7",
    userMessageBg: "#E1E8EA",
    userMessageText: "userAmber",
    customMessageBg: "#E5EBED",
    customMessageText: "ink",
    customMessageLabel: "#7C5CBF",
    toolPendingBg: "#E8ECEC",
    toolSuccessBg: "#E3ECE6",
    toolErrorBg: "#EDE4E4",
    toolTitle: "ink",
    toolOutput: "gray",

    mdHeading: "#9A6A00",
    mdLink: "brand",
    mdLinkUrl: "dimGray",
    mdCode: "brand",
    mdCodeBlock: "#2F7A46",
    mdCodeBlockBorder: "lineGray",
    mdQuote: "gray",
    mdQuoteBorder: "lineGray",
    mdHr: "dimGray",
    mdListBullet: "brand",

    toolDiffAdded: "#14803C",
    toolDiffRemoved: "#C23838",
    toolDiffContext: "dimGray",

    syntaxComment: "#8A9199",
    syntaxKeyword: "#A626A4",
    syntaxFunction: "#4078F2",
    syntaxVariable: "#E45649",
    syntaxString: "#50A14F",
    syntaxNumber: "#B76B01",
    syntaxType: "#C18401",
    syntaxOperator: "#0184BC",
    syntaxPunctuation: "#383A42",

    thinkingOff: "softGray",
    thinkingMinimal: "#9DB4BC",
    thinkingLow: "#6A9AAB",
    thinkingMedium: "#3E8CA0",
    thinkingHigh: "#1F7C96",
    thinkingXhigh: "#7A6AC0",
    thinkingMax: "#A85FC0",

    bashMode: "#14803C",
  },
  export: {
    pageBg: "#F5F9FA",
    cardBg: "#FFFFFF",
    infoBg: "#FBF3DD",
  },
};

const ATEVA_THEMES: readonly AtevaThemeDefinition[] = [ATEVA_DARK_THEME, ATEVA_LIGHT_THEME];

/**
 * Write the ATEVA theme JSON files into the pi runtime themes directory.
 * Files are owned by ATEVA and refreshed on every startup so theme fixes
 * ship with the CLI; users still pick themes explicitly via `/theme`.
 */
export function syncAtevaThemes(themesDir: string): void {
  mkdirSync(themesDir, { recursive: true });
  for (const theme of ATEVA_THEMES) {
    const target = join(themesDir, `${theme.name}.json`);
    writeFileSync(target, `${JSON.stringify(theme, null, 2)}\n`, "utf8");
  }
}
