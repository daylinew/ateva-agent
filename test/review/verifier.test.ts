import { describe, expect, it } from "vitest";

import type { ReviewCandidate } from "../../src/review/types.js";
import { confirmedFindings, parseReviewVerification } from "../../src/review/verifier.js";

const candidate: ReviewCandidate = {
  summary: "Two candidates.",
  findings: [
    {
      id: "ONE",
      severity: "high",
      title: "Confirmed defect",
      category: "correctness",
      path: "src/app.ts",
      line: 1,
      evidence: "Evidence one.",
      impact: "Impact one.",
      recommendation: "Fix one.",
      confidence: 0.9,
    },
    {
      id: "TWO",
      severity: "medium",
      title: "Speculative defect",
      category: "correctness",
      path: "src/app.ts",
      line: 2,
      evidence: "Evidence two.",
      impact: "Impact two.",
      recommendation: "Fix two.",
      confidence: 0.6,
    },
  ],
  checkedAreas: [],
  limitations: [],
};

describe("review finding verification", () => {
  it("keeps only independently confirmed candidates", () => {
    const result = parseReviewVerification(JSON.stringify({
      decisions: [
        { id: "ONE", status: "confirmed", reason: "Repository evidence proves it." },
        { id: "TWO", status: "rejected", reason: "A caller prevents this state." },
      ],
    }), candidate);

    expect(confirmedFindings(candidate, result).map((finding) => finding.id)).toEqual(["ONE"]);
  });

  it("accepts one fenced verification result surrounded by model commentary", () => {
    const result = parseReviewVerification(`All claims were checked.
\`\`\`json
{
  "decisions": [
    { "id": "ONE", "status": "confirmed", "reason": "Repository evidence proves it." },
    { "id": "TWO", "status": "rejected", "reason": "A caller prevents this state." }
  ]
}
\`\`\`
End of verification.`, candidate);

    expect(result.decisions.map((decision) => decision.status)).toEqual([
      "confirmed",
      "rejected",
    ]);
  });

  it("fails closed when a verifier omits a candidate", () => {
    expect(() => parseReviewVerification(JSON.stringify({
      decisions: [{ id: "ONE", status: "confirmed", reason: "Confirmed." }],
    }), candidate)).toThrow("Verifier omitted candidate findings: TWO");
  });
});
