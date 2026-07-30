import { describe, expect, it } from "vitest";

import {
  parseReviewSpec,
  renderReviewInstructions,
  resolveReviewInputs,
} from "../../src/review/spec.js";

const reviewSpec = `---
apiVersion: ateva-agent/v1
kind: ReviewSpec
metadata:
  name: service-review
spec:
  inputs:
    - name: focus
      description: Review focus
      env: REVIEW_FOCUS
  gate:
    failOn: [critical, high]
---
# Requirements

Focus on {{ inputs.focus }}.
`;

describe("ReviewSpec", () => {
  it("accepts a plain Markdown rule and applies product defaults", () => {
    const loaded = parseReviewSpec(
      "# 基础代码评审\n\n检查正确性和安全问题，并使用简体中文输出报告。",
      "basic.md",
    );

    expect(loaded.document.metadata).toEqual({
      name: "basic",
      title: "基础代码评审",
    });
    expect(loaded.document.spec.source.type).toBe("git-diff");
    expect(loaded.document.spec.reviewer.profile).toBe("reviewer");
    expect(loaded.document.spec.gate.failOn).toEqual(["critical", "high"]);
    expect(loaded.document.spec.report).toMatchObject({
      title: "基础代码评审",
      language: "zh-CN",
      outputs: ["json", "markdown", "coverage"],
    });
    expect(loaded.body).toContain("检查正确性和安全问题");
  });

  it("accepts lightweight name and description frontmatter as a Markdown rule", () => {
    const loaded = parseReviewSpec(
      [
        "---",
        "name: peps-svn",
        "description: 从 SVN 获取源码并执行 PEPS 代码评审。",
        "---",
        "# SVN CDD PEPS Review",
        "",
        "检查本次变更并生成 HTML 报告。",
      ].join("\n"),
      "peps-svn.md",
    );

    expect(loaded.document.metadata).toEqual({
      name: "peps-svn",
      title: "SVN CDD PEPS Review",
    });
    expect(loaded.document.spec.report).toMatchObject({
      language: "zh-CN",
      outputs: ["json", "markdown", "html", "coverage"],
    });
    expect(loaded.body).toContain("从 SVN 获取源码并执行 PEPS 代码评审。");
    expect(loaded.body).toContain("检查本次变更并生成 HTML 报告。");
  });

  it("enables HTML when a plain Markdown rule explicitly requests an HTML report", () => {
    const loaded = parseReviewSpec(
      "# 基础代码评审\n\n使用简体中文，需要 Markdown 和美观的 HTML 报告。",
      "basic.md",
    );
    expect(loaded.document.spec.report.outputs).toEqual([
      "json",
      "markdown",
      "html",
      "coverage",
    ]);

    const withoutHtml = parseReviewSpec("# 基础代码评审\n\n不需要生成 HTML 报告。", "basic.md");
    expect(withoutHtml.document.spec.report.outputs).toEqual(["json", "markdown", "coverage"]);
  });

  it("parses Markdown frontmatter, resolves CI inputs, and renders requirements", async () => {
    const loaded = parseReviewSpec(reviewSpec, "review.md");
    const inputs = await resolveReviewInputs({
      spec: loaded,
      env: { REVIEW_FOCUS: "authentication regressions" },
      ci: true,
    });

    expect(loaded.document.spec.source.type).toBe("git-diff");
    expect(loaded.document.spec.execution).toMatchObject({
      maxParallel: 4,
      moduleDepth: 1,
      verifyFindings: true,
      failOnIncomplete: true,
    });
    expect(loaded.document.spec.report.language).toBe("en-US");
    expect(loaded.document.spec.report.outputs).toEqual([
      "json",
      "markdown",
      "gitlab-code-quality",
      "coverage",
    ]);
    expect(loaded.document.spec.report.markdownSections).toEqual([
      "summary",
      "findings",
      "coverage",
      "checked-areas",
      "verification",
      "limitations",
      "provenance",
    ]);
    expect(renderReviewInstructions(loaded, inputs)).toContain(
      "Focus on authentication regressions.",
    );
  });

  it("parses user-owned path checks and relationship policies", () => {
    const configured = parseReviewSpec(reviewSpec.replace(
      "  gate:",
      [
        "  reviewer:",
        "    profile: automotive-reviewer",
        "    checks:",
        "      - id: memory-safety",
        "        focus: Check bounds and pointer lifetime.",
        "        include: [\"**/*.c\", \"**/*.h\"]",
        "    relationships:",
        "      - id: header-source",
        "        focus: Check declarations against definitions.",
        "        include: [\"**/*.c\", \"**/*.h\"]",
        "        minFiles: 2",
        "        groupByModule: true",
        "  execution:",
        "    moduleDepth: 2",
        "  gate:",
      ].join("\n"),
    ));

    expect(configured.document.spec.reviewer.profile).toBe("automotive-reviewer");
    expect(configured.document.spec.reviewer.checks[0]).toMatchObject({
      id: "memory-safety",
      include: ["**/*.c", "**/*.h"],
      exclude: [],
    });
    expect(configured.document.spec.reviewer.relationships[0]).toMatchObject({
      id: "header-source",
      minFiles: 2,
      groupByModule: true,
    });
    expect(configured.document.spec.execution.moduleDepth).toBe(2);
  });

  it("parses report language and safe user templates", () => {
    const configured = parseReviewSpec(reviewSpec.replace(
      "  gate:",
      [
        "  report:",
        "    language: zh-CN",
        "    contentGuidance: 使用简体中文并保留代码符号。",
        "    markdownTemplate: |",
        "      # {{title}}",
        "      {{summary}}",
        "      {{findings}}",
        "    findingTemplate: |",
        "      - {{severity}} {{title}} {{location}}",
        "      {{recommendation}}",
        "  gate:",
      ].join("\n"),
    ));

    expect(configured.document.spec.report).toMatchObject({
      language: "zh-CN",
      contentGuidance: "使用简体中文并保留代码符号。",
      markdownTemplate: "# {{title}}\n{{summary}}\n{{findings}}\n",
      findingTemplate: "- {{severity}} {{title}} {{location}}\n{{recommendation}}\n",
    });
  });

  it("rejects unknown report template placeholders", () => {
    expect(() => parseReviewSpec(reviewSpec.replace(
      "  gate:",
      "  report:\n    markdownTemplate: '{{unknownField}}'\n  gate:",
    ))).toThrow("Unknown report markdownTemplate placeholder");
  });

  it("fails before Agent execution when a required CI input is missing", async () => {
    const loaded = parseReviewSpec(reviewSpec);

    await expect(resolveReviewInputs({ spec: loaded, ci: true })).rejects.toThrow(
      "Missing required ReviewSpec input 'focus' in CI",
    );
  });

  it("uses an interactive provider outside CI", async () => {
    const loaded = parseReviewSpec(reviewSpec);
    const inputs = await resolveReviewInputs({
      spec: loaded,
      ci: false,
      inputProvider: {
        async request(input) {
          expect(input.name).toBe("focus");
          return "transaction integrity";
        },
      },
    });

    expect(inputs.focus).toBe("transaction integrity");
  });

  it("rejects duplicate inputs and unknown frontmatter fields", () => {
    expect(() =>
      parseReviewSpec(reviewSpec.replace("  gate:", "  unexpected: true\n  gate:")),
    ).toThrow("Unrecognized key");
    expect(() =>
      parseReviewSpec(
        reviewSpec.replace(
          "  gate:",
          "    - name: focus\n      description: Duplicate\n  gate:",
        ),
      ),
    ).toThrow("Duplicate review input");
    expect(() =>
      parseReviewSpec(
        reviewSpec.replace(
          "  gate:",
          "  report:\n    markdownSections: [summary, summary]\n  gate:",
        ),
      ),
    ).toThrow("markdownSections must not contain duplicates");
  });
});
