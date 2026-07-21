import { createHash } from "node:crypto";

export interface LoopGuardPolicy {
  maxTurns: number;
  maxToolCalls: number;
  maxRepeatedToolCalls: number;
  maxNoProgressTurns: number;
}

export type LoopGuardCode =
  | "MAX_TURNS"
  | "MAX_TOOL_CALLS"
  | "REPEATED_TOOL_CALL"
  | "NO_PROGRESS";

export interface LoopGuardTrip {
  code: LoopGuardCode;
  message: string;
  turns: number;
  toolCalls: number;
}

export interface ToolObservation {
  toolName: string;
  input: unknown;
}

/**
 * Deterministic guard for unattended runs. It does not try to infer whether a
 * task is "good"; it only stops measurable runaway patterns.
 */
export class AgentLoopGuard {
  readonly policy: Readonly<LoopGuardPolicy>;
  #turns = 0;
  #toolCalls = 0;
  #consecutiveFingerprint: string | undefined;
  #consecutiveCount = 0;
  #turnFingerprints: string[] = [];
  #previousTurnDigest: string | undefined;
  #noProgressTurns = 0;
  #trip: LoopGuardTrip | undefined;

  constructor(policy: LoopGuardPolicy) {
    this.policy = Object.freeze({ ...policy });
  }

  get turns(): number {
    return this.#turns;
  }

  get toolCalls(): number {
    return this.#toolCalls;
  }

  get trip(): LoopGuardTrip | undefined {
    return this.#trip ? { ...this.#trip } : undefined;
  }

  observeToolCall(observation: ToolObservation): LoopGuardTrip | undefined {
    if (this.#trip) return this.trip;
    this.#toolCalls += 1;
    const fingerprint = fingerprintToolCall(observation.toolName, observation.input);
    this.#turnFingerprints.push(fingerprint);
    if (fingerprint === this.#consecutiveFingerprint) this.#consecutiveCount += 1;
    else {
      this.#consecutiveFingerprint = fingerprint;
      this.#consecutiveCount = 1;
    }

    if (this.#toolCalls > this.policy.maxToolCalls) {
      return this.#setTrip("MAX_TOOL_CALLS", `Agent exceeded ${this.policy.maxToolCalls} tool calls.`);
    }
    if (this.#consecutiveCount > this.policy.maxRepeatedToolCalls) {
      return this.#setTrip(
        "REPEATED_TOOL_CALL",
        `Agent repeated the same tool call more than ${this.policy.maxRepeatedToolCalls} times.`,
      );
    }
    return undefined;
  }

  observeTurnEnd(): LoopGuardTrip | undefined {
    if (this.#trip) return this.trip;
    this.#turns += 1;
    const digest = createHash("sha256").update(this.#turnFingerprints.join("\n")).digest("hex");
    if (this.#turnFingerprints.length > 0 && digest === this.#previousTurnDigest) {
      this.#noProgressTurns += 1;
    } else {
      this.#noProgressTurns = 0;
    }
    this.#previousTurnDigest = digest;
    this.#turnFingerprints = [];

    if (this.#turns > this.policy.maxTurns) {
      return this.#setTrip("MAX_TURNS", `Agent exceeded ${this.policy.maxTurns} turns.`);
    }
    if (this.#noProgressTurns >= this.policy.maxNoProgressTurns) {
      return this.#setTrip(
        "NO_PROGRESS",
        `Agent repeated an unchanged turn ${this.#noProgressTurns + 1} times.`,
      );
    }
    return undefined;
  }

  #setTrip(code: LoopGuardCode, message: string): LoopGuardTrip {
    this.#trip = { code, message, turns: this.#turns, toolCalls: this.#toolCalls };
    return this.trip as LoopGuardTrip;
  }
}

export function fingerprintToolCall(toolName: string, input: unknown): string {
  return createHash("sha256")
    .update(toolName.trim().toLowerCase())
    .update("\0")
    .update(stableStringify(input))
    .digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}
