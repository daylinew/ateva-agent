# ATEVA Agent code review

ATEVA Agent is a CI-agnostic code-review engine. It consumes a trusted Markdown `ReviewSpec` and a bounded Git diff; it does not create or manage pipelines, runners, webhooks, merge policies, or repository hosting. Engineers can invoke it directly, and external CI systems can run the same command.

For a remote Git or SVN repository, the CLI fetches the selected revisions into an isolated temporary checkout, reviews a bounded diff, writes artifacts to the caller's output directory, and removes the checkout. SVN revisions are converted to two local Git snapshots so the same review, verification, coverage, and gate implementation is reused.

The review pipeline is:

1. Resolve and bound the Git diff.
2. Split changed files and hunks into domain-neutral component `ReviewUnit` objects using the configured module depth.
3. Apply user-defined `checks` to matching paths and create supplemental units only for user-defined `relationships`.
4. Review independent units concurrently with isolated, read-only Agents.
5. Independently verify every candidate finding in a separate Agent session.
6. Deduplicate confirmed findings, calculate file/unit coverage, and evaluate the merge gate locally.

Repository `AGENTS.md`, Skills, prompt templates, executable extensions, context tools, shell, write tools, and MCP are disabled for review sessions. Reviewers can use only `read`, `grep`, `find`, and `ls` to inspect code directly relevant to their bounded unit. Diff and repository content remain explicitly untrusted data.

## Commands

```text
ateva-agent review rules
ateva-agent review --repo <gitlab-url> --<rule-name> --branch <branch>
ateva-agent review --repo <gitlab-url> --spec <spec.md> --branch <branch>
ateva-agent review --repo <svn-url> --<rule-name>
ateva-agent review --repo <svn-url> --spec <spec.md> --base r12345
ateva-agent review validate <spec.md>
ateva-agent review plan <spec.md> --base <commit> --head <commit>
ateva-agent review run <spec.md> --base <commit> --head <commit>
```

Named flags such as `--peps` resolve to `<ATEVA_AGENT_HOME>/review-rules/peps.md`. `ATEVA_REVIEW_RULES_DIR` overrides that directory. `--ci` is only a non-interactive execution switch for callers such as runners; it does not make ATEVA Agent a CI orchestrator.

### SVN repositories

HTTP(S) URLs containing an `/svn/` path segment, `svn://` URLs, and `svn+ssh://` URLs are detected automatically. Use `--vcs svn` for other layouts. The SVN URL must identify the trunk, branch, tag, or subdirectory to review; `--branch` is Git-only.

By default the CLI uses `svn log --limit 2` for the selected path and compares those two path-relevant revisions. `--base 12345` and `--base r12345` select an explicit older revision while the newest path revision remains the head. The report records the original sanitized SVN URL and SVN revision labels instead of temporary Git commit IDs.

The CLI requires an SVN command-line client. On Windows it searches the normal PATH plus common TortoiseSVN, SlikSVN, and VisualSVN Server locations. `ATEVA_SVN_COMMAND` can point to a specific executable. Authentication and certificate trust use the user's SVN configuration cache; configure first-time access with `svn info <url>`. Externals are ignored, and the temporary SVN working copy is removed after the review.

`review plan` performs only local Git analysis and prints the exact files, semantic units, hunk coverage IDs, and deferred binary surfaces; it never initializes a model. Use it before `review run` to inspect and validate the exact review scope.

Outside CI, unresolved required inputs are requested from an interactive terminal. In CI, `--ci` disables prompts and fails during preflight. Values can be supplied with repeatable `--input name=value` arguments or through the environment variable declared by each input.

The CLI emits progress as units start, complete, verify, or fail. `--json` suppresses progress messages so stdout remains machine-readable.

## ReviewSpec execution controls

```yaml
spec:
  execution:
    maxParallel: 4
    maxFilesPerUnit: 8
    maxUnitDiffBytes: 120000
    moduleDepth: 2
    verifyFindings: true
    failOnIncomplete: true
```

- `maxParallel` bounds simultaneous Agent sessions.
- `maxFilesPerUnit` and `maxUnitDiffBytes` bound primary review context. Oversized files are split at diff-hunk boundaries and oversized hunks are split into tracked parts.
- `moduleDepth` controls how many leading path segments form a component scope; the engine does not assign frontend, backend or industry-specific categories.
- `verifyFindings` enables independent evidence verification before findings enter the final report.
- `failOnIncomplete` blocks the gate when a unit fails, a verifier fails, or binary content is deferred.

Review policy is supplied by the user-owned ReviewSpec rather than compiled into the planner:

```yaml
spec:
  reviewer:
    profile: automotive-reviewer
    checks:
      - id: realtime-concurrency
        focus: Check ISR/task races, reentrancy, blocking behavior and timing regressions.
        include: ["**/*.c", "**/*.h"]
        exclude: ["vendor/**", "generated/**"]
    relationships:
      - id: declaration-implementation
        focus: Check declarations, definitions, macros, units and ownership across headers and source.
        include: ["**/*.c", "**/*.h"]
        minFiles: 2
        groupByModule: true
```

Each matching component receives the configured check focuses. A relationship creates an additional evidence pass only when enough matching changed files exist. With no checks, the engine uses one general-correctness fallback; with no relationships, it creates none. See `examples/reviews/automotive-embedded-c.md` for an editable automotive template.

The user-owned ReviewSpec controls the language, content guidance, section selection and Markdown layout without allowing the model to redefine the deterministic report and gate contract:

```yaml
spec:
  report:
    title: 项目代码评审报告
    language: zh-CN
    contentGuidance: 使用简体中文，保留代码符号、文件路径和必要英文缩写。
    outputs: [json, markdown, html, gitlab-code-quality, coverage]
    markdownSections: [summary, findings, coverage, verification, limitations, provenance]
    markdownTemplate: |
      # {{title}}
      > 合并结论：**{{gate}}**
      ## 摘要
      {{summary}}
      ## 问题
      {{findings}}
      ## 覆盖率
      {{coverage}}
    findingTemplate: |
      ### [{{severity}}] {{title}}
      - 位置：`{{location}}`
      **证据：** {{evidence}}
      **影响：** {{impact}}
      **建议：** {{recommendation}}
```

`language` supports `en-US` and `zh-CN` and is sent to every reviewer so all human-facing JSON values use that language. `contentGuidance` controls audience, terminology and writing requirements. `markdownTemplate` controls the complete document, while `findingTemplate` controls each finding. Templates are data-only and accept validated placeholders; they cannot execute code.

Top-level placeholders include `title`, `gate`, `gateVerdict`, `summary`, `findings`, `findingsCount`, `coverage`, coverage counts, `checkedAreas`, `verification`, `limitations`, `provenance`, source revisions, model metadata and timestamps. Finding placeholders include `id`, `severity`, `title`, `category`, `location`, `path`, revision side, line range, confidence, evidence, impact and recommendation. `review validate` rejects unknown or malformed placeholders.

When no custom template is supplied, `markdownSections` selects and orders the built-in localized sections. HTML is rendered from the validated structured report with built-in escaping and a self-contained style. The canonical JSON finding schema, GitLab Code Quality format and local gate remain fixed even when human-readable presentation changes.

## Artifacts and exit status

The default output directory is `.ateva-review` and can contain:

- `review-report.json`: canonical schema v2 report, confirmed findings, verification counts, and gate.
- `review-report.md`: human-readable report.
- `review-report.html`: self-contained human-readable HTML report when `html` is requested.
- `gl-code-quality-report.json`: GitLab Code Quality annotations.
- `coverage.json`: reviewed, failed, and deferred files, semantic units, and hunk coverage IDs.

Exit status is `0` when the deterministic gate passes, `1` when it blocks or review execution fails, and `2` for invalid CLI usage. A blocking GitLab job must not use `allow_failure`. The GitLab project must also require a successful pipeline before merge.

## Optional runner invocation

A GitLab Runner can invoke the same public CLI command used by an engineer:

```text
ateva-agent review --repo <authenticated-gitlab-url> --peps --branch <branch> --ci
```

Repository authentication, protected variables, pipeline policy, artifact retention, and merge requirements belong to the external GitLab configuration. ATEVA Agent only returns its deterministic exit status and report artifacts. The included GitLab files are examples for consumers, not a CI subsystem managed by ATEVA Agent.
## Gate trust boundary

The model cannot set the final verdict. A finding must match the fixed schema, point to a changed file, reference a valid head-revision line, and survive independent verification. The local gate blocks on configured severities and, by default, incomplete coverage. Stable final finding IDs are derived locally after cross-unit deduplication.
