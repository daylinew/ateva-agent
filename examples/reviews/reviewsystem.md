---
apiVersion: ateva-agent/v1
kind: ReviewSpec
metadata:
  name: reviewsystem-gitlab-review
  title: ReviewSystem Merge Request Review
spec:
  inputs:
    - name: risk_context
      description: Business or technical risk context for this change
      required: false
      env: ATEVA_REVIEW_RISK_CONTEXT
      default: Standard ReviewSystem web and server change
  source:
    type: git-diff
    maxChangedFiles: 200
    maxDiffBytes: 800000
  reviewer:
    profile: reviewer
    checks:
      - id: server-correctness
        title: NestJS server correctness
        focus: Verify controller/service boundaries, DTO validation, authorization, persistence, concurrency, error handling, identifiers, and time-unit conversion.
        include: ["server/**"]
      - id: web-correctness
        title: Vue client correctness
        focus: Verify state transitions, API parameters and responses, pagination, editing, deletion, empty results, and null handling.
        include: ["web/**"]
    relationships:
      - id: server-web-contract
        title: Server and web contract consistency
        focus: Trace provider and consumer field names, types, optionality, identifiers, time units, status codes, and failure behavior across the changed server and web code.
        include:
          - "server/src/modules/survey/**"
          - "server/src/modules/surveyResponse/**"
          - "web/src/management/api/**"
          - "web/src/management/pages/analysis/**"
        minFiles: 2
        groupByModule: false
  execution:
    maxParallel: 4
    maxFilesPerUnit: 8
    maxUnitDiffBytes: 120000
    moduleDepth: 1
    verifyFindings: true
    failOnIncomplete: true
  interaction:
    ciOnMissingInput: fail
  gate:
    failOn: [critical, high]
  report:
    title: ReviewSystem 代码评审报告
    language: zh-CN
    contentGuidance: 使用简体中文描述问题、证据、影响、修复建议、已检查区域和局限；保留代码标识符、文件路径、API 字段名及必要英文技术术语。
    outputs: [json, markdown, gitlab-code-quality, coverage]
    markdownSections: [summary, findings, coverage, verification, limitations, provenance]
    markdownTemplate: |
      # {{title}}

      > 合并结论：**{{gate}}**

      ## 执行摘要

      {{summary}}

      ## 问题清单

      {{findings}}

      ## 评审覆盖

      {{coverage}}

      ## 已检查区域

      {{checkedAreas}}

      ## 独立验证

      {{verification}}

      ## 局限与未覆盖内容

      {{limitations}}

      ## 来源与追溯

      {{provenance}}
    findingTemplate: |
      ### [{{severity}}] {{title}}

      - 问题编号：`{{id}}`
      - 代码位置：`{{location}}`
      - 问题类别：{{category}}
      - 置信度：{{confidence}}

      **代码证据**

      {{evidence}}

      **实际影响**

      {{impact}}

      **修复建议**

      {{recommendation}}
---
# Review objective

Review this GitLab merge request for concrete defects introduced by the supplied diff.

Risk context: {{ inputs.risk_context }}

# Required checks

1. Verify NestJS controller/service boundaries, DTO validation, authorization, error handling, and persistence behavior.
2. Verify Vue state transitions, API parameter/response compatibility, pagination, editing and deletion behavior.
3. Pay special attention to time-unit conversions, identifiers, array indexes, empty results, null values, and concurrent updates.
4. Check that server and web changes agree on field names, units, optional values, and failure behavior.
5. Identify missing tests only when a specific changed behavior has no protection and a realistic regression can be stated.
6. Treat binary archives as unreviewable and record that fact under limitations; do not invent findings about their contents.

# Finding policy

- Report only findings caused by or exposed by the changed code.
- `critical`: immediate security compromise, irreversible data loss, or service-wide outage.
- `high`: likely runtime failure, authorization bypass, material data corruption, or a core workflow regression.
- `medium`: concrete defect with narrower impact or a reliable maintainability failure.
- `low` and `info`: non-blocking improvements backed by evidence.
- Every finding must cite a valid line in a changed text file and include evidence, impact, and a focused remediation.
- If evidence is insufficient, put the uncertainty in `limitations` instead of creating a speculative finding.
