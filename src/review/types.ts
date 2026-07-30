import { z } from "zod";

export const REVIEW_API_VERSION = "ateva-agent/v1" as const;
export const REVIEW_KIND = "ReviewSpec" as const;

export const reviewSeveritySchema = z.enum(["critical", "high", "medium", "low", "info"]);
export type ReviewSeverity = z.infer<typeof reviewSeveritySchema>;

const reviewInputSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  description: z.string().min(1),
  required: z.boolean().default(true),
  default: z.string().optional(),
  env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/u).optional(),
}).strict();

const reviewPathPatternSchema = z.string().min(1).max(256).refine(
  (pattern) => !pattern.includes("\0") && !pattern.startsWith("/"),
  "Review path patterns must be repository-relative globs",
);

export const reviewCheckDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  title: z.string().min(1).max(120).optional(),
  focus: z.string().min(1).max(2_000),
  include: z.array(reviewPathPatternSchema).min(1).max(32).default(["**/*"]),
  exclude: z.array(reviewPathPatternSchema).max(32).default([]),
}).strict();

export const reviewRelationshipDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  title: z.string().min(1).max(120).optional(),
  focus: z.string().min(1).max(2_000),
  include: z.array(reviewPathPatternSchema).min(1).max(32),
  exclude: z.array(reviewPathPatternSchema).max(32).default([]),
  minFiles: z.number().int().min(2).max(50).default(2),
  groupByModule: z.boolean().default(true),
}).strict();

const reviewOutputSchema = z.enum(["json", "markdown", "html", "gitlab-code-quality", "coverage"]);
export type ReviewOutputFormat = z.infer<typeof reviewOutputSchema>;

export const reviewMarkdownSectionSchema = z.enum([
  "summary",
  "findings",
  "coverage",
  "checked-areas",
  "verification",
  "limitations",
  "provenance",
]);
export type ReviewMarkdownSection = z.infer<typeof reviewMarkdownSectionSchema>;

export const reviewReportLanguageSchema = z.enum(["en-US", "zh-CN"]);
export type ReviewReportLanguage = z.infer<typeof reviewReportLanguageSchema>;

export const REVIEW_MARKDOWN_TEMPLATE_FIELDS = [
  "title",
  "gate",
  "gateVerdict",
  "summary",
  "findings",
  "findingsCount",
  "coverage",
  "coverageStatus",
  "changedFiles",
  "reviewedFiles",
  "failedFiles",
  "deferredFiles",
  "semanticUnits",
  "checkedAreas",
  "verification",
  "limitations",
  "provenance",
  "base",
  "head",
  "specDigest",
  "agentProfile",
  "agentSessions",
  "provider",
  "model",
  "startedAt",
  "finishedAt",
] as const;

export const REVIEW_FINDING_TEMPLATE_FIELDS = [
  "id",
  "severity",
  "title",
  "category",
  "path",
  "side",
  "line",
  "endLine",
  "location",
  "confidence",
  "evidence",
  "impact",
  "recommendation",
] as const;

const reportMarkdownTemplateSchema = reportTemplateSchema(
  REVIEW_MARKDOWN_TEMPLATE_FIELDS,
  50_000,
  "report markdownTemplate",
);
const reportFindingTemplateSchema = reportTemplateSchema(
  REVIEW_FINDING_TEMPLATE_FIELDS,
  10_000,
  "report findingTemplate",
);

const DEFAULT_MARKDOWN_SECTIONS: readonly ReviewMarkdownSection[] = [
  "summary",
  "findings",
  "coverage",
  "checked-areas",
  "verification",
  "limitations",
  "provenance",
];

export const reviewSpecDocumentSchema = z.object({
  apiVersion: z.literal(REVIEW_API_VERSION),
  kind: z.literal(REVIEW_KIND),
  metadata: z.object({
    name: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/u),
    title: z.string().min(1).optional(),
  }).strict(),
  spec: z.object({
    inputs: z.array(reviewInputSchema).max(32).default([]),
    source: z.object({
      type: z.literal("git-diff").default("git-diff"),
      maxChangedFiles: z.number().int().positive().max(2_000).default(200),
      maxDiffBytes: z.number().int().positive().max(5_000_000).default(500_000),
    }).strict().default({
      type: "git-diff",
      maxChangedFiles: 200,
      maxDiffBytes: 500_000,
    }),
    reviewer: z.object({
      profile: z.enum(["reviewer", "automotive-reviewer"]).default("reviewer"),
      checks: z.array(reviewCheckDefinitionSchema).max(32).default([]),
      relationships: z.array(reviewRelationshipDefinitionSchema).max(16).default([]),
    }).strict().default({ profile: "reviewer", checks: [], relationships: [] }),
    execution: z.object({
      maxParallel: z.number().int().positive().max(16).default(4),
      maxFilesPerUnit: z.number().int().positive().max(50).default(8),
      maxUnitDiffBytes: z.number().int().positive().max(1_000_000).default(120_000),
      moduleDepth: z.number().int().min(1).max(8).default(1),
      verifyFindings: z.boolean().default(true),
      failOnIncomplete: z.boolean().default(true),
    }).strict().default({
      maxParallel: 4,
      maxFilesPerUnit: 8,
      maxUnitDiffBytes: 120_000,
      moduleDepth: 1,
      verifyFindings: true,
      failOnIncomplete: true,
    }),
    interaction: z.object({
      ciOnMissingInput: z.literal("fail").default("fail"),
    }).strict().default({ ciOnMissingInput: "fail" }),
    gate: z.object({
      failOn: z.array(reviewSeveritySchema).min(1).default(["critical", "high"]),
    }).strict().default({ failOn: ["critical", "high"] }),
    report: z.object({
      title: z.string().min(1).optional(),
      language: reviewReportLanguageSchema.default("en-US"),
      contentGuidance: z.string().min(1).max(4_000).optional(),
      markdownTemplate: reportMarkdownTemplateSchema.optional(),
      findingTemplate: reportFindingTemplateSchema.optional(),
      noFindingsText: z.string().min(1).max(1_000).optional(),
      outputs: z.array(reviewOutputSchema).min(1).default([
        "json",
        "markdown",
        "gitlab-code-quality",
        "coverage",
      ]),
      markdownSections: z.array(reviewMarkdownSectionSchema).min(1).max(7).default([
        ...DEFAULT_MARKDOWN_SECTIONS,
      ]),
    }).strict().default({
      language: "en-US",
      outputs: ["json", "markdown", "gitlab-code-quality", "coverage"],
      markdownSections: [...DEFAULT_MARKDOWN_SECTIONS],
    }),
  }).strict(),
}).strict().superRefine((document, context) => {
  const names = new Set<string>();
  const checkIds = document.spec.reviewer.checks.map((check) => check.id);
  if (new Set(checkIds).size !== checkIds.length) {
    context.addIssue({
      code: "custom",
      path: ["spec", "reviewer", "checks"],
      message: "Review check ids must be unique",
    });
  }
  const relationshipIds = document.spec.reviewer.relationships.map((relationship) => relationship.id);
  if (new Set(relationshipIds).size !== relationshipIds.length) {
    context.addIssue({
      code: "custom",
      path: ["spec", "reviewer", "relationships"],
      message: "Review relationship ids must be unique",
    });
  }
  const sections = document.spec.report.markdownSections;
  if (new Set(sections).size !== sections.length) {
    context.addIssue({
      code: "custom",
      path: ["spec", "report", "markdownSections"],
      message: "Review report markdownSections must not contain duplicates",
    });
  }
  for (const [index, input] of document.spec.inputs.entries()) {
    if (names.has(input.name)) {
      context.addIssue({
        code: "custom",
        path: ["spec", "inputs", index, "name"],
        message: `Duplicate review input: ${input.name}`,
      });
    }
    names.add(input.name);
  }
});

function reportTemplateSchema(
  allowedFields: readonly string[],
  maxLength: number,
  label: string,
): z.ZodType<string> {
  const allowed = new Set(allowedFields);
  const placeholder = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/gu;
  return z.string().min(1).max(maxLength).superRefine((template, context) => {
    for (const match of template.matchAll(placeholder)) {
      if (!allowed.has(match[1]!)) {
        context.addIssue({
          code: "custom",
          message: `Unknown ${label} placeholder: ${match[1]}`,
        });
      }
    }
    const remainder = template.replace(placeholder, "");
    if (remainder.includes("{{") || remainder.includes("}}")) {
      context.addIssue({
        code: "custom",
        message: `Invalid ${label} placeholder syntax`,
      });
    }
  });
}

export type ReviewSpecDocument = z.infer<typeof reviewSpecDocumentSchema>;
export type ReviewInputDefinition = ReviewSpecDocument["spec"]["inputs"][number];
export type ReviewCheckDefinition = ReviewSpecDocument["spec"]["reviewer"]["checks"][number];
export type ReviewRelationshipDefinition = ReviewSpecDocument["spec"]["reviewer"]["relationships"][number];

export interface LoadedReviewSpec {
  readonly sourcePath: string;
  readonly body: string;
  readonly document: ReviewSpecDocument;
  readonly digest: string;
}

export const reviewFindingSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  severity: reviewSeveritySchema,
  title: z.string().min(1).max(240),
  category: z.string().min(1).max(80),
  path: z.string().min(1).max(1_024),
  side: z.enum(["head", "base"]).optional(),
  line: z.number().int().positive(),
  endLine: z.number().int().positive().optional(),
  evidence: z.string().min(1).max(4_000),
  impact: z.string().min(1).max(4_000),
  recommendation: z.string().min(1).max(4_000),
  confidence: z.number().min(0).max(1),
}).strict().superRefine((finding, context) => {
  if (finding.endLine !== undefined && finding.endLine < finding.line) {
    context.addIssue({
      code: "custom",
      path: ["endLine"],
      message: "endLine must be greater than or equal to line",
    });
  }
});

export const reviewCandidateSchema = z.object({
  summary: z.string().min(1).max(8_000),
  findings: z.array(reviewFindingSchema).max(500),
  checkedAreas: z.array(z.string().min(1).max(240)).max(100).default([]),
  limitations: z.array(z.string().min(1).max(500)).max(100).default([]),
}).strict();

export type ReviewFinding = z.infer<typeof reviewFindingSchema>;
export type ReviewCandidate = z.infer<typeof reviewCandidateSchema>;

export interface GitReviewSource {
  readonly repository: string;
  readonly base: string;
  readonly head: string;
  readonly changedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly diff: string;
}

export type ReviewUnitKind = "component" | "relationship";

export interface ReviewUnit {
  readonly id: string;
  readonly kind: ReviewUnitKind;
  readonly label: string;
  readonly scope: string;
  readonly checkIds: readonly string[];
  readonly focus: string;
  readonly files: readonly string[];
  readonly coverageIds: readonly string[];
  readonly diff: string;
  readonly supplemental: boolean;
  readonly deferredReason?: string;
}

export type ReviewCoverageStatus = "reviewed" | "failed" | "deferred";

export interface ReviewCoverageUnit {
  readonly id: string;
  readonly kind: ReviewUnitKind;
  readonly label: string;
  readonly scope: string;
  readonly checkIds: readonly string[];
  readonly files: readonly string[];
  readonly coverageIds: readonly string[];
  readonly supplemental: boolean;
  readonly status: ReviewCoverageStatus;
  readonly deferredReason?: string;
  readonly sessionId?: string;
  readonly verifierSessionId?: string;
  readonly summary?: string;
  readonly error?: string;
}

export interface ReviewFileCoverage {
  readonly path: string;
  readonly status: ReviewCoverageStatus;
  readonly unitIds: readonly string[];
  readonly coverageIds: readonly string[];
}

export interface ReviewCoverage {
  readonly status: "complete" | "incomplete";
  readonly changedFiles: number;
  readonly reviewedFiles: number;
  readonly failedFiles: number;
  readonly deferredFiles: number;
  readonly files: readonly ReviewFileCoverage[];
  readonly units: readonly ReviewCoverageUnit[];
}

export interface ReviewVerificationSummary {
  readonly enabled: boolean;
  readonly candidates: number;
  readonly confirmed: number;
  readonly rejected: number;
  readonly failed: number;
}

export interface ReviewGateResult {
  readonly verdict: "pass" | "block";
  readonly failOn: readonly ReviewSeverity[];
  readonly blockingFindingIds: readonly string[];
  readonly blockingReasons: readonly string[];
  readonly counts: Readonly<Record<ReviewSeverity, number>>;
}

export interface ReviewFinalReport {
  readonly schemaVersion: 2;
  readonly review: {
    readonly name: string;
    readonly title: string;
    readonly specPath: string;
    readonly specDigest: string;
    readonly startedAt: string;
    readonly finishedAt: string;
  };
  readonly source: Omit<GitReviewSource, "diff">;
  readonly agent: {
    readonly profile: string;
    readonly sessionIds: readonly string[];
    readonly provider?: string;
    readonly model?: string;
  };
  readonly result: ReviewCandidate;
  readonly coverage: ReviewCoverage;
  readonly verification: ReviewVerificationSummary;
  readonly gate: ReviewGateResult;
}

export interface ReviewInputRequest {
  readonly name: string;
  readonly description: string;
}

export interface ReviewInputProvider {
  request(input: ReviewInputRequest): Promise<string>;
}

export interface ReviewArtifactPaths {
  readonly json?: string;
  readonly markdown?: string;
  readonly html?: string;
  readonly gitlabCodeQuality?: string;
  readonly coverage?: string;
}

export interface ReviewRunResult {
  readonly report: ReviewFinalReport;
  readonly artifacts: ReviewArtifactPaths;
}

export type ReviewProgressEvent =
  | {
      readonly type: "plan";
      readonly units: number;
      readonly files: number;
      readonly paths: readonly string[];
      readonly base: string;
      readonly head: string;
    }
  | {
      readonly type: "unit-started";
      readonly unitId: string;
      readonly label: string;
      readonly scope: string;
      readonly files: readonly string[];
      readonly checkIds: readonly string[];
      readonly index: number;
      readonly total: number;
    }
  | {
      readonly type: "unit-verification-started";
      readonly unitId: string;
      readonly findings: number;
    }
  | {
      readonly type: "unit-completed";
      readonly unitId: string;
      readonly findings: number;
      readonly verified: boolean;
    }
  | {
      readonly type: "unit-failed";
      readonly unitId: string;
      readonly label: string;
      readonly files: readonly string[];
      readonly error: string;
      readonly deferred: boolean;
    };
