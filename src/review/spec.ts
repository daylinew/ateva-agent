import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";

import { parse as parseYaml } from "yaml";
import { ZodError } from "zod";

import {
  REVIEW_API_VERSION,
  REVIEW_KIND,
  reviewSpecDocumentSchema,
  type LoadedReviewSpec,
  type ReviewInputProvider,
  type ReviewOutputFormat,
} from "./types.js";

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/u;
const INPUT_PLACEHOLDER = /\{\{\s*inputs\.([a-z][a-z0-9_-]{0,63})\s*\}\}/gu;

export async function loadReviewSpec(path: string): Promise<LoadedReviewSpec> {
  const sourcePath = resolve(path);
  const text = await readFile(sourcePath, "utf8");
  return parseReviewSpec(text, sourcePath);
}

export function parseReviewSpec(text: string, sourcePath = "<memory>"): LoadedReviewSpec {
  const normalized = text.replace(/^\uFEFF/u, "");
  const matched = FRONTMATTER.exec(normalized);
  if (!matched) return parsePlainMarkdownSpec(normalized, sourcePath);
  const yaml = matched[1] ?? "";
  const body = (matched[2] ?? "").trim();
  if (!body) throw new Error(`ReviewSpec ${sourcePath} must include review instructions after frontmatter.`);

  let raw: unknown;
  try {
    raw = parseYaml(yaml);
  } catch (error) {
    throw new Error(`Invalid ReviewSpec YAML in ${sourcePath}: ${errorMessage(error)}`);
  }

  const lightweight = parseLightweightRuleMetadata(raw, sourcePath);
  if (lightweight) {
    return parsePlainMarkdownSpec(body, sourcePath, {
      ...lightweight,
      digestSource: text,
    });
  }
  try {
    const document = reviewSpecDocumentSchema.parse(raw);
    return {
      sourcePath,
      body,
      document,
      digest: createHash("sha256").update(text, "utf8").digest("hex"),
    };
  } catch (error) {
    if (error instanceof ZodError) {
      const issues = error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new Error(`Invalid ReviewSpec ${sourcePath}: ${issues}`);
    }
    throw error;
  }
}

function parsePlainMarkdownSpec(
  text: string,
  sourcePath: string,
  metadata: {
    readonly name?: string;
    readonly description?: string;
    readonly digestSource?: string;
  } = {},
): LoadedReviewSpec {
  const markdownBody = text.trim();
  const body = metadata.description
    ? `${metadata.description}\n\n${markdownBody}`
    : markdownBody;
  if (!body) throw new Error(`ReviewSpec ${sourcePath} must include review instructions.`);
  const title = firstMarkdownHeading(markdownBody) ?? metadata.name ?? inferredRuleName(sourcePath);
  const language = /[\u3400-\u9fff]/u.test(body) ? "zh-CN" : "en-US";
  const document = reviewSpecDocumentSchema.parse({
    apiVersion: REVIEW_API_VERSION,
    kind: REVIEW_KIND,
    metadata: {
      name: metadata.name ?? inferredRuleName(sourcePath),
      title,
    },
    spec: {
      report: {
        title,
        language,
        contentGuidance: language === "zh-CN"
          ? "遵循规则文档中的评审重点和报告要求，使用简体中文，保持内容简洁。"
          : "Follow the review and report requirements in the rule document. Keep the response concise.",
        outputs: inferPlainMarkdownOutputs(body),
        markdownSections: [
          "summary",
          "findings",
          "coverage",
          "checked-areas",
          "verification",
          "limitations",
          "provenance",
        ],
      },
    },
  });
  return {
    sourcePath,
    body,
    document,
    digest: createHash("sha256").update(metadata.digestSource ?? text, "utf8").digest("hex"),
  };
}

function parseLightweightRuleMetadata(
  raw: unknown,
  sourcePath: string,
): {
  readonly name?: string;
  readonly description?: string;
} | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length === 0 ||
    !keys.every((key) => key === "name" || key === "description")
  ) {
    return undefined;
  }

  const name = record.name;
  if (
    name !== undefined &&
    (typeof name !== "string" || !/^[a-z][a-z0-9-]{1,63}$/u.test(name))
  ) {
    throw new Error(
      `Invalid lightweight review rule ${sourcePath}: name must use lowercase letters, numbers, and hyphens.`,
    );
  }
  const description = record.description;
  if (
    description !== undefined &&
    (typeof description !== "string" || !description.trim() || description.length > 4_000)
  ) {
    throw new Error(
      `Invalid lightweight review rule ${sourcePath}: description must be a non-empty string up to 4000 characters.`,
    );
  }
  return {
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof description === "string" ? { description: description.trim() } : {}),
  };
}

function inferPlainMarkdownOutputs(body: string): readonly ReviewOutputFormat[] {
  const outputs: ReviewOutputFormat[] = ["json", "markdown"];
  const requestsHtml = /(?:\bhtml\b\s*(?:格式|版|报告)?|网页(?:版)?报告)/iu.test(body);
  const rejectsHtml =
    /(?:不需要|无需|无须|不要|禁止)(?:生成|输出|提供)?[^。\n]{0,16}(?:\bhtml\b|网页(?:版)?报告)/iu
      .test(body);
  if (requestsHtml && !rejectsHtml) outputs.push("html");
  outputs.push("coverage");
  return outputs;
}

function firstMarkdownHeading(text: string): string | undefined {
  return /^#[ \t]+(.+)$/mu.exec(text)?.[1]?.trim();
}

function inferredRuleName(sourcePath: string): string {
  const stem = basename(sourcePath, extname(sourcePath))
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 57);
  if (/^[a-z][a-z0-9-]{1,63}$/u.test(stem)) return stem;
  const suffix = createHash("sha256").update(sourcePath, "utf8").digest("hex").slice(0, 12);
  return `review-${suffix}`;
}

export async function resolveReviewInputs(options: {
  readonly spec: LoadedReviewSpec;
  readonly values?: Readonly<Record<string, string>>;
  readonly env?: NodeJS.ProcessEnv;
  readonly ci: boolean;
  readonly inputProvider?: ReviewInputProvider;
}): Promise<Readonly<Record<string, string>>> {
  const definitions = options.spec.document.spec.inputs;
  const known = new Set(definitions.map((input) => input.name));
  for (const supplied of Object.keys(options.values ?? {})) {
    if (!known.has(supplied)) throw new Error(`Unknown ReviewSpec input: ${supplied}`);
  }

  const resolvedInputs: Record<string, string> = {};
  for (const input of definitions) {
    const explicit = options.values?.[input.name];
    const fromEnvironment = input.env ? options.env?.[input.env] : undefined;
    const value = firstNonEmpty(explicit, fromEnvironment, input.default);
    if (value !== undefined) {
      resolvedInputs[input.name] = value;
      continue;
    }
    if (!input.required) continue;
    if (options.ci) {
      throw new Error(
        `Missing required ReviewSpec input '${input.name}' in CI. Pass --input ${input.name}=value` +
          (input.env ? ` or set ${input.env}.` : "."),
      );
    }
    if (!options.inputProvider) {
      throw new Error(
        `Missing required ReviewSpec input '${input.name}' and no interactive input provider is available.`,
      );
    }
    const requested = (await options.inputProvider.request({
      name: input.name,
      description: input.description,
    })).trim();
    if (!requested) throw new Error(`Required ReviewSpec input '${input.name}' was left empty.`);
    resolvedInputs[input.name] = requested;
  }
  return Object.freeze(resolvedInputs);
}

export function renderReviewInstructions(
  spec: LoadedReviewSpec,
  inputs: Readonly<Record<string, string>>,
): string {
  return spec.body.replace(INPUT_PLACEHOLDER, (_placeholder, name: string) => {
    const value = inputs[name];
    if (value === undefined) {
      throw new Error(`ReviewSpec references unresolved input: ${name}`);
    }
    return value;
  });
}

function firstNonEmpty(...values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.trim()) return value;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
