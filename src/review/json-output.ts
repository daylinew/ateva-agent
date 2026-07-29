interface ParseAttempt {
  readonly parsed: boolean;
  readonly value?: unknown;
}

/**
 * Parse one model-produced JSON value without trusting surrounding prose.
 * Direct JSON is preferred. Otherwise exactly one fenced or embedded object
 * must parse successfully; ambiguous outputs fail closed.
 */
export function parseSingleJsonObject(output: string): unknown {
  const normalized = output.trim();
  const direct = tryParseJson(normalized);
  if (direct.parsed) return direct.value;

  const fences = [...normalized.matchAll(
    /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/giu,
  )];
  const fencedValues = fences
    .map((match) => tryParseJson(match[1]?.trim() ?? ""))
    .filter((attempt) => attempt.parsed);
  const embeddedValues = embeddedJsonValues(normalized);
  if (
    fencedValues.length === 1 &&
    embeddedValues.length === 1 &&
    JSON.stringify(fencedValues[0]?.value) === JSON.stringify(embeddedValues[0])
  ) {
    return fencedValues[0]?.value;
  }
  if (fences.length > 0) {
    throw new SyntaxError("Model output contained invalid or ambiguous fenced JSON.");
  }

  if (embeddedValues.length === 1) return embeddedValues[0];
  throw new SyntaxError("Model output did not contain exactly one valid JSON object.");
}

function tryParseJson(value: string): ParseAttempt {
  try {
    return { parsed: true, value: JSON.parse(value) as unknown };
  } catch {
    return { parsed: false };
  }
}

function embeddedJsonValues(output: string): unknown[] {
  const values: unknown[] = [];
  for (let start = 0; start < output.length; start += 1) {
    if (output[start] !== "{") continue;
    const end = findObjectEnd(output, start);
    if (end === undefined) continue;
    const attempt = tryParseJson(output.slice(start, end + 1));
    if (attempt.parsed) values.push(attempt.value);
    start = end;
  }
  return values;
}

function findObjectEnd(output: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < output.length; index += 1) {
    const character = output[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}
