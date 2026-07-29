import { ZodError, z } from "zod";

import { parseSingleJsonObject } from "./json-output.js";
import type { ReviewCandidate, ReviewFinding } from "./types.js";

const verificationDecisionSchema = z.object({
  id: z.string().min(1).max(128),
  status: z.enum(["confirmed", "rejected"]),
  reason: z.string().min(1).max(2_000),
}).strict();

const verificationResultSchema = z.object({
  decisions: z.array(verificationDecisionSchema).max(500),
}).strict();

export interface ReviewVerificationResult {
  readonly decisions: readonly {
    readonly id: string;
    readonly status: "confirmed" | "rejected";
    readonly reason: string;
  }[];
}

export function parseReviewVerification(
  output: string,
  candidate: ReviewCandidate,
): ReviewVerificationResult {
  let parsed: unknown;
  try {
    parsed = parseSingleJsonObject(output);
  } catch {
    throw new Error("Verifier returned invalid JSON. Candidate findings were not trusted.");
  }

  let result: z.infer<typeof verificationResultSchema>;
  try {
    result = verificationResultSchema.parse(parsed);
  } catch (error) {
    if (error instanceof ZodError) {
      const issues = error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new Error(`Verifier returned a result that violates the contract: ${issues}`);
    }
    throw error;
  }

  const expected = new Set(candidate.findings.map((finding) => finding.id));
  const seen = new Set<string>();
  for (const decision of result.decisions) {
    if (!expected.has(decision.id)) {
      throw new Error(`Verifier returned an unknown finding id: ${decision.id}`);
    }
    if (seen.has(decision.id)) {
      throw new Error(`Verifier returned duplicate finding id: ${decision.id}`);
    }
    seen.add(decision.id);
  }
  const missing = [...expected].filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new Error(`Verifier omitted candidate findings: ${missing.join(", ")}`);
  }
  return { decisions: Object.freeze(result.decisions) };
}

export function confirmedFindings(
  candidate: ReviewCandidate,
  verification: ReviewVerificationResult,
): readonly ReviewFinding[] {
  const confirmed = new Set(
    verification.decisions
      .filter((decision) => decision.status === "confirmed")
      .map((decision) => decision.id),
  );
  return Object.freeze(candidate.findings.filter((finding) => confirmed.has(finding.id)));
}

