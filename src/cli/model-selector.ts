export interface SelectableModelLike {
  reference: string;
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export interface ModelCatalogLike {
  models: readonly SelectableModelLike[];
  error?: string;
}

export interface ModelSelectorWriter {
  write(text: string): void;
}

export interface ModelSelectorTerminal {
  readLine(prompt: string): Promise<string | undefined>;
  cancelPendingRead(): void;
}

export interface ChooseModelOptions {
  terminal: ModelSelectorTerminal;
  stdout: ModelSelectorWriter;
  stderr: ModelSelectorWriter;
  loadCatalog: () => ModelCatalogLike | Promise<ModelCatalogLike>;
  currentReference?: string;
  initialQuery?: string;
  initialCatalog?: ModelCatalogLike;
  setActiveCancel?: (cancel: (() => void) | undefined) => void;
}

const PAGE_SIZE = 10;
const SELECTOR_PROMPT = "ATEVA Agent model [编号/搜索/r刷新/n下一页/p上一页/q取消]> ";

/**
 * Open the line-oriented model selector used by CMD and other basic terminals.
 * Returning undefined means the selection was cancelled or stdin was closed.
 */
export async function chooseModel(
  options: ChooseModelOptions,
): Promise<SelectableModelLike | undefined> {
  let cancelled = false;
  const cancel = (): void => {
    cancelled = true;
    try {
      options.terminal.cancelPendingRead();
    } catch {
      // Cancelling is best-effort when the terminal has no pending read.
    }
  };
  options.setActiveCancel?.(cancel);

  try {
    let catalog = options.initialCatalog ?? (await loadModelCatalog(options));
    reportCatalogError(catalog, options.stderr);
    if (cancelled) return undefined;

    let query = options.initialQuery?.trim() ?? "";
    const exactInitialMatch = query ? findExactModelMatch(catalog.models, query) : undefined;
    if (exactInitialMatch) return exactInitialMatch;

    let page = 0;
    while (!cancelled) {
      const models = prepareModels(catalog.models, options.currentReference, query);
      const pageCount = Math.max(1, Math.ceil(models.length / PAGE_SIZE));
      page = Math.min(page, pageCount - 1);
      renderModelPage(options.stdout, models, {
        currentReference: options.currentReference,
        query,
        page,
        pageCount,
      });

      const rawInput = await options.terminal.readLine(SELECTOR_PROMPT);
      if (cancelled || rawInput === undefined) return undefined;
      const input = rawInput.trim();
      const command = input.toLocaleLowerCase();

      if (!input || command === "q" || command === "cancel" || command === "0") {
        return undefined;
      }
      if (command === "r") {
        catalog = await loadModelCatalog(options);
        reportCatalogError(catalog, options.stderr);
        page = 0;
        continue;
      }
      if (command === "n") {
        if (page + 1 < pageCount) page += 1;
        else options.stderr.write("[ATEVA Agent] Already on the last model page.\n");
        continue;
      }
      if (command === "p") {
        if (page > 0) page -= 1;
        else options.stderr.write("[ATEVA Agent] Already on the first model page.\n");
        continue;
      }

      if (/^\d+$/u.test(input)) {
        const selectedIndex = Number.parseInt(input, 10) - 1;
        const visibleStart = page * PAGE_SIZE;
        const visibleEnd = Math.min(visibleStart + PAGE_SIZE, models.length);
        if (selectedIndex >= visibleStart && selectedIndex < visibleEnd) {
          const selected = models[selectedIndex];
          if (selected) return selected;
        }
        const visibleRange =
          visibleEnd > visibleStart
            ? `${visibleStart + 1}-${visibleEnd}`
            : "none";
        options.stderr.write(
          `[ATEVA Agent] Model number ${input} is not displayed on page ${page + 1} ` +
            `(visible numbers: ${visibleRange}).\n`,
        );
        continue;
      }
      query = input;
      page = 0;
    }
    return undefined;
  } finally {
    options.setActiveCancel?.(undefined);
  }
}

/**
 * Resolve a case-insensitive exact provider/id reference, or a bare model id
 * when that id is unique across providers.
 */
export function findExactModelMatch(
  models: readonly SelectableModelLike[],
  query: string,
): SelectableModelLike | undefined {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return undefined;

  const uniqueModels = uniqueByReference(models);
  if (normalizedQuery.includes("/")) {
    const matches = uniqueModels.filter((model) =>
      [model.reference, `${model.provider}/${model.id}`].some(
        (reference) => reference.toLocaleLowerCase() === normalizedQuery,
      ),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  const matches = uniqueModels.filter(
    (model) => model.id.toLocaleLowerCase() === normalizedQuery,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

async function loadModelCatalog(options: ChooseModelOptions): Promise<ModelCatalogLike> {
  try {
    return await options.loadCatalog();
  } catch (error) {
    options.stderr.write(
      `[ATEVA Agent] models.json load error: ${errorMessage(error)}\n`,
    );
    return { models: [] };
  }
}

function reportCatalogError(catalog: ModelCatalogLike, stderr: ModelSelectorWriter): void {
  if (!catalog.error) return;
  stderr.write(`[ATEVA Agent] models.json error:\n${catalog.error}\n`);
}

function prepareModels(
  models: readonly SelectableModelLike[],
  currentReference: string | undefined,
  query: string,
): SelectableModelLike[] {
  const current = currentReference?.toLocaleLowerCase();
  const scored = uniqueByReference(models)
    .map((model) => ({ model, score: fuzzyModelScore(model, query) }))
    .filter(
      (entry): entry is { model: SelectableModelLike; score: number } =>
        entry.score !== undefined,
    );

  scored.sort((left, right) => {
    const leftCurrent = left.model.reference.toLocaleLowerCase() === current;
    const rightCurrent = right.model.reference.toLocaleLowerCase() === current;
    if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1;
    if (left.score !== right.score) return left.score - right.score;
    return left.model.reference.localeCompare(right.model.reference, undefined, {
      sensitivity: "base",
    });
  });
  return scored.map((entry) => entry.model);
}

function fuzzyModelScore(model: SelectableModelLike, query: string): number | undefined {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return 0;

  const fields = [model.reference, model.provider, model.id, model.name].map((field) =>
    field.toLocaleLowerCase(),
  );
  if (fields.some((field) => field === normalizedQuery)) return 0;
  if (fields.some((field) => field.startsWith(normalizedQuery))) return 10;

  const directIndex = Math.min(
    ...fields.map((field) => {
      const index = field.indexOf(normalizedQuery);
      return index === -1 ? Number.POSITIVE_INFINITY : index;
    }),
  );
  if (Number.isFinite(directIndex)) return 20 + directIndex;

  const tokens = normalizedQuery.split(/\s+/u);
  let total = 100;
  for (const token of tokens) {
    const tokenScore = Math.min(...fields.map((field) => subsequenceScore(token, field)));
    if (!Number.isFinite(tokenScore)) return undefined;
    total += tokenScore;
  }
  return total;
}

function subsequenceScore(needle: string, haystack: string): number {
  let haystackIndex = 0;
  let previousMatch = -1;
  let score = 0;
  for (const character of needle) {
    const match = haystack.indexOf(character, haystackIndex);
    if (match === -1) return Number.POSITIVE_INFINITY;
    score += previousMatch === -1 ? match : match - previousMatch - 1;
    previousMatch = match;
    haystackIndex = match + 1;
  }
  return score;
}

function renderModelPage(
  stdout: ModelSelectorWriter,
  models: readonly SelectableModelLike[],
  state: {
    currentReference: string | undefined;
    query: string;
    page: number;
    pageCount: number;
  },
): void {
  stdout.write("\nATEVA Agent model selector\n");
  stdout.write(
    `Filter: ${state.query || "(all)"}  Page ${state.page + 1}/${state.pageCount}  ` +
      `${models.length} model${models.length === 1 ? "" : "s"}\n`,
  );
  stdout.write("    #  Model                              Name                     Context  Reasoning\n");

  const start = state.page * PAGE_SIZE;
  const visible = models.slice(start, start + PAGE_SIZE);
  if (visible.length === 0) {
    stdout.write("       No models match this search. Enter another search or r to refresh.\n");
    return;
  }

  const current = state.currentReference?.toLocaleLowerCase();
  for (let offset = 0; offset < visible.length; offset += 1) {
    const model = visible[offset];
    if (!model) continue;
    const number = start + offset + 1;
    const marker = model.reference.toLocaleLowerCase() === current ? "*" : " ";
    stdout.write(
      `${marker} ${String(number).padStart(3)}  ` +
        `${truncate(model.reference, 34).padEnd(34)} ` +
        `${truncate(model.name, 24).padEnd(24)} ` +
        `${formatContextWindow(model.contextWindow).padStart(8)}  ` +
        `${model.reasoning ? "yes" : "no"}\n`,
    );
  }
}

function formatContextWindow(contextWindow: number | undefined): string {
  if (contextWindow === undefined || !Number.isFinite(contextWindow)) return "-";
  if (contextWindow >= 1_000_000) {
    const millions = contextWindow / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (contextWindow >= 1_000) {
    const thousands = contextWindow / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}K`;
  }
  return String(contextWindow);
}

function truncate(value: string, width: number): string {
  return value.length <= width ? value : `${value.slice(0, Math.max(0, width - 1))}…`;
}

function uniqueByReference(models: readonly SelectableModelLike[]): SelectableModelLike[] {
  const seen = new Set<string>();
  const unique: SelectableModelLike[] = [];
  for (const model of models) {
    const key = model.reference.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(model);
  }
  return unique;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
