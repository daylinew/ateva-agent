import { BRAND } from "../../brand.js";

/**
 * Shared mutable state for the ATEVA interactive chrome (header + footer).
 * The pi extension updates fields from lifecycle events; components read
 * the latest values on every render.
 */
export interface AtevaUiState {
  version: string;
  workspace: string;
  agentId: string;
  agentDisplayName: string;
  agentDescription: string;
  modelReference: string | undefined;
  thinkingLevel: string | undefined;
  sessionId: string | undefined;
}

export function createAtevaUiState(): AtevaUiState {
  return {
    version: BRAND.version,
    workspace: "",
    agentId: "",
    agentDisplayName: "",
    agentDescription: "",
    modelReference: undefined,
    thinkingLevel: undefined,
    sessionId: undefined,
  };
}

/** Rotating usage tips shown on the right side of the footer. */
export const ATEVA_FOOTER_TIPS: readonly string[] = [
  "/help · commands & shortcuts",
  "/model · switch model",
  "/agent · switch profile",
  "/sessions · browse history",
  "! · run a shell command",
  "@ · mention files",
  "shift+tab · cycle thinking",
  "ctrl+o · expand tool output",
  "esc · interrupt the agent",
];

export function footerTipFor(nowMs: number): string {
  const index = Math.floor(nowMs / 10_000) % ATEVA_FOOTER_TIPS.length;
  return ATEVA_FOOTER_TIPS[index] ?? ATEVA_FOOTER_TIPS[0]!;
}
