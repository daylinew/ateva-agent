import { createHash } from "node:crypto";

import type {
  GitReviewSource,
  ReviewCheckDefinition,
  ReviewRelationshipDefinition,
  ReviewUnit,
  ReviewUnitKind,
} from "./types.js";

export interface ReviewPlanOptions {
  readonly maxFilesPerUnit: number;
  readonly maxUnitDiffBytes: number;
  readonly moduleDepth: number;
  readonly checks: readonly ReviewCheckDefinition[];
  readonly relationships: readonly ReviewRelationshipDefinition[];
}

interface FilePatch {
  readonly path: string;
  readonly diff: string;
}

interface PatchSegment {
  readonly path: string;
  readonly module: string;
  readonly diff: string;
  readonly coverageIds: readonly string[];
  readonly deferredReason?: string;
}

const GENERAL_CHECK: ReviewCheckDefinition = {
  id: "general-correctness",
  title: "General correctness",
  focus: "Review the changed behavior for concrete correctness, security, reliability, interface, and regression defects.",
  include: ["**/*"],
  exclude: [],
};

const BINARY_DIFF = /(?:^|\n)(?:Binary files .* differ|GIT binary patch)(?:\n|$)/u;
const globCache = new Map<string, RegExp>();

export function planReviewUnits(
  source: GitReviewSource,
  options: ReviewPlanOptions,
): readonly ReviewUnit[] {
  const checks = options.checks.length > 0 ? options.checks : [GENERAL_CHECK];
  const relationships = options.relationships;
  const filePatches = splitFilePatches(source);
  const primarySegments = filePatches.flatMap((patch) =>
    segmentFilePatch(patch, options.moduleDepth, options.maxUnitDiffBytes),
  );

  const components: ReviewUnit[] = [];
  const modules = groupSegments(primarySegments, (segment) => segment.module);
  for (const [module, segments] of modules) {
    const policyGroups = groupSegments(segments, (segment) =>
      applicableChecks([segment.path], checks).map((check) => check.id).join("\0") || GENERAL_CHECK.id,
    );
    for (const policySegments of policyGroups.values()) {
      const assignedChecks = applicableChecks([policySegments[0]!.path], checks);
      components.push(...packUnits({
        kind: "component",
        scope: module,
        label: `Component ${module}`,
        segments: policySegments,
        options,
        supplemental: false,
        resolveChecks: () => assignedChecks,
      }));
    }
  }

  const relationshipUnits: ReviewUnit[] = [];
  for (const relationship of relationships) {
    const matched = primarySegments.filter(
      (segment) => !segment.deferredReason && matchesDefinition(segment.path, relationship),
    );
    const groups = relationship.groupByModule
      ? groupSegments(matched, (segment) => segment.module)
      : new Map([[relationship.id, matched]]);
    for (const [group, segments] of groups) {
      if (new Set(segments.map((segment) => segment.path)).size < relationship.minFiles) continue;
      relationshipUnits.push(...packUnits({
        kind: "relationship",
        scope: relationship.groupByModule ? `${relationship.id}:${group}` : relationship.id,
        label: relationship.title ?? relationship.id,
        segments,
        options,
        supplemental: true,
        resolveChecks: () => [{
          id: relationship.id,
          title: relationship.title,
          focus: relationship.focus,
          include: relationship.include,
          exclude: relationship.exclude,
        }],
      }));
    }
  }

  const units = [...components, ...relationshipUnits];
  if (units.length === 0) throw new Error("The Git diff could not be divided into review units.");
  return Object.freeze(units);
}

function splitFilePatches(source: GitReviewSource): readonly FilePatch[] {
  const starts = [...source.diff.matchAll(/^diff --git /gmu)].map((match) => match.index);
  if (starts.length !== source.changedFiles.length) {
    throw new Error(
      `Cannot safely map ${starts.length} diff sections to ${source.changedFiles.length} changed files.`,
    );
  }
  return Object.freeze(
    starts.map((start, index) => ({
      path: source.changedFiles[index]!,
      diff: source.diff.slice(start, starts[index + 1] ?? source.diff.length).trimEnd(),
    })),
  );
}

function segmentFilePatch(
  patch: FilePatch,
  moduleDepth: number,
  maxBytes: number,
): readonly PatchSegment[] {
  const module = moduleForPath(patch.path, moduleDepth);
  if (BINARY_DIFF.test(patch.diff)) {
    return [{
      path: patch.path,
      module,
      diff: patch.diff,
      coverageIds: [`file:${patch.path}`],
      deferredReason: "Git reported a binary patch; source content is unavailable to the reviewer.",
    }];
  }

  const hunks = parseHunks(patch);
  if (Buffer.byteLength(patch.diff, "utf8") <= maxBytes || hunks.length === 0) {
    return [{
      path: patch.path,
      module,
      diff: patch.diff,
      coverageIds: hunks.length > 0 ? hunks.map((hunk) => hunk.coverageId) : [`file:${patch.path}`],
    }];
  }

  const firstHunk = hunks[0]!;
  const header = patch.diff.slice(0, firstHunk.start).trimEnd();
  const budget = Math.max(1_024, maxBytes - Buffer.byteLength(header, "utf8") - 2);
  const pieces: PatchSegment[] = [];
  let currentText = "";
  let currentCoverage: string[] = [];
  const flush = (): void => {
    if (!currentText) return;
    pieces.push({
      path: patch.path,
      module,
      diff: `${header}\n${currentText.trimEnd()}`,
      coverageIds: Object.freeze([...currentCoverage]),
    });
    currentText = "";
    currentCoverage = [];
  };

  for (const hunk of hunks) {
    if (Buffer.byteLength(hunk.text, "utf8") > budget) {
      flush();
      const chunks = splitTextByBytes(hunk.text, budget);
      for (const [partIndex, chunk] of chunks.entries()) {
        pieces.push({
          path: patch.path,
          module,
          diff: `${header}\n${chunk.trimEnd()}`,
          coverageIds: [`${hunk.coverageId}:part-${partIndex + 1}`],
        });
      }
      continue;
    }
    const next = currentText ? `${currentText}${hunk.text}` : hunk.text;
    if (currentText && Buffer.byteLength(next, "utf8") > budget) flush();
    currentText += hunk.text;
    currentCoverage.push(hunk.coverageId);
  }
  flush();
  return Object.freeze(pieces);
}

function parseHunks(patch: FilePatch): readonly {
  readonly start: number;
  readonly text: string;
  readonly coverageId: string;
}[] {
  const matches = [...patch.diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@.*$/gmu)];
  return Object.freeze(matches.map((match, index) => {
    const start = match.index;
    const end = matches[index + 1]?.index ?? patch.diff.length;
    const newStart = Number(match[1]);
    const newCount = Number(match[2] ?? "1");
    return {
      start,
      text: patch.diff.slice(start, end),
      coverageId: `${patch.path}:${newStart}:${newCount}:hunk-${index + 1}`,
    };
  }));
}

function splitTextByBytes(text: string, maxBytes: number): readonly string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of text.match(/.*(?:\n|$)/gu) ?? []) {
    if (!line) continue;
    if (current && Buffer.byteLength(current + line, "utf8") > maxBytes) {
      chunks.push(current);
      current = "";
    }
    if (Buffer.byteLength(line, "utf8") <= maxBytes) {
      current += line;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    let remaining = line;
    while (remaining) {
      let length = Math.min(remaining.length, maxBytes);
      while (length > 1 && Buffer.byteLength(remaining.slice(0, length), "utf8") > maxBytes) {
        length = Math.floor(length * 0.8);
      }
      chunks.push(remaining.slice(0, length));
      remaining = remaining.slice(length);
    }
  }
  if (current) chunks.push(current);
  return Object.freeze(chunks);
}

function packUnits(context: {
  readonly kind: ReviewUnitKind;
  readonly scope: string;
  readonly label: string;
  readonly segments: readonly PatchSegment[];
  readonly options: ReviewPlanOptions;
  readonly supplemental: boolean;
  readonly resolveChecks: (files: readonly string[]) => readonly ReviewCheckDefinition[];
}): readonly ReviewUnit[] {
  const groups: PatchSegment[][] = [];
  let current: PatchSegment[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    groups.push(current);
    current = [];
  };

  for (const segment of context.segments) {
    if (segment.deferredReason) {
      flush();
      groups.push([segment]);
      continue;
    }
    const candidate = [...current, segment];
    const files = new Set(candidate.map((item) => item.path));
    const bytes = Buffer.byteLength(candidate.map((item) => item.diff).join("\n\n"), "utf8");
    if (
      current.length > 0 &&
      (files.size > context.options.maxFilesPerUnit || bytes > context.options.maxUnitDiffBytes)
    ) {
      flush();
    }
    current.push(segment);
  }
  flush();

  return Object.freeze(groups.map(
    (segments, index) => createUnit({ ...context, segments, sequence: index + 1 }),
  ));
}

function createUnit(context: {
  readonly kind: ReviewUnitKind;
  readonly scope: string;
  readonly label: string;
  readonly segments: readonly PatchSegment[];
  readonly supplemental: boolean;
  readonly resolveChecks: (files: readonly string[]) => readonly ReviewCheckDefinition[];
  readonly sequence: number;
}): ReviewUnit {
  const files = [...new Set(context.segments.map((segment) => segment.path))];
  const coverageIds = [...new Set(context.segments.flatMap((segment) => segment.coverageIds))];
  const checks = context.resolveChecks(files);
  const effectiveChecks = checks.length > 0 ? checks : [GENERAL_CHECK];
  const checkIds = effectiveChecks.map((check) => check.id);
  const focus = effectiveChecks
    .map((check) => `${check.title ?? check.id}: ${check.focus}`)
    .join("\n");
  const seed = [context.kind, context.scope, ...files, ...coverageIds, ...checkIds].join("\0");
  const digest = createHash("sha256").update(seed, "utf8").digest("hex").slice(0, 12);
  const deferredReason = context.segments.find((segment) => segment.deferredReason)?.deferredReason;
  return {
    id: `${context.kind}-${digest}`,
    kind: context.kind,
    label: `${context.label} review ${context.sequence}`,
    scope: context.scope,
    checkIds: Object.freeze(checkIds),
    focus,
    files: Object.freeze(files),
    coverageIds: Object.freeze(coverageIds),
    diff: context.segments.map((segment) => segment.diff).join("\n\n"),
    supplemental: context.supplemental,
    ...(deferredReason ? { deferredReason } : {}),
  };
}

function applicableChecks(
  files: readonly string[],
  checks: readonly ReviewCheckDefinition[],
): readonly ReviewCheckDefinition[] {
  return checks.filter((check) => files.some((path) => matchesDefinition(path, check)));
}

function matchesDefinition(
  path: string,
  definition: Pick<ReviewCheckDefinition, "include" | "exclude">,
): boolean {
  const normalized = normalizePath(path);
  return definition.include.some((pattern) => matchesGlob(normalized, pattern)) &&
    !definition.exclude.some((pattern) => matchesGlob(normalized, pattern));
}

function matchesGlob(path: string, pattern: string): boolean {
  const normalizedPattern = normalizePath(pattern);
  let regex = globCache.get(normalizedPattern);
  if (!regex) {
    let source = "^";
    for (let index = 0; index < normalizedPattern.length; index += 1) {
      const character = normalizedPattern[index]!;
      if (character === "*") {
        if (normalizedPattern[index + 1] === "*") {
          index += 1;
          if (normalizedPattern[index + 1] === "/") {
            index += 1;
            source += "(?:.*/)?";
          } else {
            source += ".*";
          }
        } else {
          source += "[^/]*";
        }
      } else if (character === "?") {
        source += "[^/]";
      } else {
        source += character.replace(/[\\^$+.()|{}[\]]/gu, "\\$&");
      }
    }
    regex = new RegExp(`${source}$`, "u");
    globCache.set(normalizedPattern, regex);
  }
  return regex.test(path);
}

function groupSegments(
  segments: readonly PatchSegment[],
  key: (segment: PatchSegment) => string,
): Map<string, PatchSegment[]> {
  const groups = new Map<string, PatchSegment[]>();
  for (const segment of segments) {
    const group = key(segment);
    const existing = groups.get(group);
    if (existing) existing.push(segment);
    else groups.set(group, [segment]);
  }
  return groups;
}

function moduleForPath(path: string, depth: number): string {
  const parts = normalizePath(path).split("/").filter(Boolean);
  if (parts.length <= 1) return "root";
  return parts.slice(0, Math.min(depth, parts.length - 1)).join("/");
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}
