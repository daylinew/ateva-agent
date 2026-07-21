import type {
  ExtensionAPI,
  InlineExtension,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

import type { AgentProfile } from "../agents/types.js";

const CODE_MUTATION_TOOLS = new Set(["edit", "write"]);

export const AUTOMATIC_CODE_VERIFICATION_PROMPT = `ATEVA Agent automatic code verification is now required because this task changed files.

Review the changes made during the task and run the smallest relevant verification available in this repository. Prefer focused regression tests for the changed behavior, then the applicable typecheck, build, lint, or static diagnostic when useful. Add or update a regression test when the change needs one and doing so is within the original task scope. If a check fails because of the change, diagnose it, fix the code, and rerun the failed check. Do not claim a check passed unless you executed it successfully.

Do not skip verification unless execution is impossible, blocked by tool policy, or the user explicitly prohibited it. If blocked, report the exact command that should be run and the concrete reason it could not run. In the final response, summarize the completed code changes and list every verification command with its outcome.`;

/** Code-changing profiles must be able to both modify files and execute verification commands. */
export function supportsAutomaticCodeVerification(profile: AgentProfile): boolean {
  return profile.tools.includes("bash") &&
    (profile.tools.includes("edit") || profile.tools.includes("write"));
}

/**
 * Tracks one user-requested agent run and schedules at most one automatic
 * verification continuation. A verification turn may repair code, but it does
 * not recursively schedule itself; the verification prompt requires rerunning
 * any check affected by those repairs.
 */
export class AutomaticCodeVerificationTracker {
  #changed = false;
  #verificationScheduled = false;

  observeToolResult(event: Pick<ToolResultEvent, "toolName" | "isError">): void {
    if (!this.#verificationScheduled && !event.isError && CODE_MUTATION_TOOLS.has(event.toolName)) {
      this.#changed = true;
    }
  }

  takeVerificationPrompt(): string | undefined {
    if (!this.#changed || this.#verificationScheduled) return undefined;
    this.#verificationScheduled = true;
    return AUTOMATIC_CODE_VERIFICATION_PROMPT;
  }

  reset(): void {
    this.#changed = false;
    this.#verificationScheduled = false;
  }
}

export interface AutomaticCodeVerificationExtensionOptions {
  enabled: boolean;
  profile: AgentProfile;
}

/** Adds the automatic verification continuation to Pi interactive/session runtimes. */
export function createAutomaticCodeVerificationExtension(
  options: AutomaticCodeVerificationExtensionOptions,
): InlineExtension | undefined {
  if (!options.enabled || !supportsAutomaticCodeVerification(options.profile)) return undefined;

  return {
    name: "ateva-automatic-code-verification",
    factory: (pi: ExtensionAPI) => {
      const tracker = new AutomaticCodeVerificationTracker();
      pi.on("tool_result", (event) => tracker.observeToolResult(event));
      pi.on("agent_end", () => {
        const prompt = tracker.takeVerificationPrompt();
        if (!prompt) return;
        pi.sendMessage(
          {
            customType: "ateva.automatic-code-verification",
            content: prompt,
            display: false,
            details: { automatic: true, profile: options.profile.id },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      });
      pi.on("agent_settled", () => tracker.reset());
    },
  };
}
