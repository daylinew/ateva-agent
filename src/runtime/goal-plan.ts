export const ATEVA_GOAL_PLAN_ENTRY_TYPE = "ateva.goal-plan.state";

export type AtevaGoalStatus = "active" | "completed";
export type AtevaPlanStepStatus = "pending" | "in_progress" | "completed";

export interface AtevaGoal {
  objective: string;
  status: AtevaGoalStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AtevaPlanStep {
  step: string;
  status: AtevaPlanStepStatus;
}

export interface AtevaGoalPlanState {
  version: 1;
  goal?: AtevaGoal;
  plan: AtevaPlanStep[];
  updatedAt?: string;
}

export type AtevaGoalPlanMutation =
  | { action: "set_goal"; objective: string }
  | { action: "complete_goal" }
  | { action: "clear_goal" }
  | { action: "set_plan"; steps: AtevaPlanStep[] }
  | { action: "update_step"; stepNumber: number; status: AtevaPlanStepStatus }
  | { action: "clear_plan" };

interface GoalPlanSessionEntry {
  type: string;
  customType?: string;
  data?: unknown;
}

const MAX_OBJECTIVE_LENGTH = 8_000;
const MAX_PLAN_STEPS = 64;
const MAX_STEP_LENGTH = 2_000;
const PLAN_STATUSES = new Set<AtevaPlanStepStatus>([
  "pending",
  "in_progress",
  "completed",
]);

export function emptyGoalPlanState(): AtevaGoalPlanState {
  return { version: 1, plan: [] };
}

export function readGoalPlanState(
  entries: readonly GoalPlanSessionEntry[],
): AtevaGoalPlanState {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry?.type === "custom" &&
      entry.customType === ATEVA_GOAL_PLAN_ENTRY_TYPE
    ) {
      return parseGoalPlanState(entry.data);
    }
  }
  return emptyGoalPlanState();
}

export function applyGoalPlanMutation(
  current: AtevaGoalPlanState,
  mutation: AtevaGoalPlanMutation,
  now = new Date(),
): AtevaGoalPlanState {
  const state = parseGoalPlanState(current);
  const timestamp = now.toISOString();

  switch (mutation.action) {
    case "set_goal": {
      const objective = requireText(
        mutation.objective,
        "Goal objective",
        MAX_OBJECTIVE_LENGTH,
      );
      return {
        version: 1,
        goal: {
          objective,
          status: "active",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        plan: [],
        updatedAt: timestamp,
      };
    }
    case "complete_goal": {
      if (!state.goal) throw new Error("No active ATEVA goal exists.");
      if (state.plan.some((step) => step.status !== "completed")) {
        throw new Error("Complete every plan step before completing the goal.");
      }
      return {
        ...state,
        goal: {
          ...state.goal,
          status: "completed",
          updatedAt: timestamp,
        },
        updatedAt: timestamp,
      };
    }
    case "clear_goal":
      return { version: 1, plan: [], updatedAt: timestamp };
    case "set_plan": {
      if (!state.goal) throw new Error("Set an ATEVA goal before creating a plan.");
      const plan = validatePlan(mutation.steps);
      return {
        ...state,
        goal: {
          ...state.goal,
          status: "active",
          updatedAt: timestamp,
        },
        plan,
        updatedAt: timestamp,
      };
    }
    case "update_step": {
      if (!Number.isInteger(mutation.stepNumber)) {
        throw new Error("Plan stepNumber must be an integer.");
      }
      const index = mutation.stepNumber - 1;
      if (index < 0 || index >= state.plan.length) {
        throw new Error(
          `Plan stepNumber must be between 1 and ${state.plan.length}.`,
        );
      }
      if (!PLAN_STATUSES.has(mutation.status)) {
        throw new Error(`Unsupported plan step status: ${String(mutation.status)}`);
      }
      const plan = state.plan.map((step, stepIndex) =>
        stepIndex === index ? { ...step, status: mutation.status } : { ...step },
      );
      validatePlan(plan);
      return {
        ...state,
        plan,
        ...(state.goal
          ? {
              goal: {
                ...state.goal,
                status: "active" as const,
                updatedAt: timestamp,
              },
            }
          : {}),
        updatedAt: timestamp,
      };
    }
    case "clear_plan":
      return {
        ...state,
        plan: [],
        ...(state.goal
          ? {
              goal: {
                ...state.goal,
                status: "active" as const,
                updatedAt: timestamp,
              },
            }
          : {}),
        updatedAt: timestamp,
      };
  }
}

export function formatGoalPlanState(state: AtevaGoalPlanState): string {
  const normalized = parseGoalPlanState(state);
  if (!normalized.goal) return "No active goal.";

  const lines = [
    `Goal (${normalized.goal.status}): ${normalized.goal.objective}`,
  ];
  if (normalized.plan.length === 0) {
    lines.push("Plan: not created.");
  } else {
    lines.push("Plan:");
    normalized.plan.forEach((item, index) => {
      const marker =
        item.status === "completed"
          ? "x"
          : item.status === "in_progress"
            ? ">"
            : " ";
      lines.push(`${index + 1}. [${marker}] ${item.step} (${item.status})`);
    });
  }
  return lines.join("\n");
}

export function appendGoalPlanSystemPrompt(
  systemPrompt: string,
  state: AtevaGoalPlanState,
): string {
  const normalized = parseGoalPlanState(state);
  if (!normalized.goal) return systemPrompt;

  const plan = normalized.plan.length === 0
    ? "No plan has been recorded yet."
    : normalized.plan
        .map(
          (item, index) =>
            `${index + 1}. [${item.status}] ${item.step}`,
        )
        .join("\n");
  return [
    systemPrompt,
    [
      "<ateva_goal>",
      `status: ${normalized.goal.status}`,
      `objective: ${normalized.goal.objective}`,
      "</ateva_goal>",
      "",
      "<ateva_plan>",
      plan,
      "</ateva_plan>",
      "",
      "Work toward the active ATEVA goal. Keep the plan current with the ateva_update_plan tool when work advances. At most one step may be in_progress. Do not mark the goal completed until every plan step is completed and the requested outcome is actually achieved.",
    ].join("\n"),
  ].join("\n\n");
}

function parseGoalPlanState(value: unknown): AtevaGoalPlanState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return emptyGoalPlanState();
  }
  const input = value as Record<string, unknown>;
  const goal = parseGoal(input.goal);
  const plan = Array.isArray(input.plan)
    ? input.plan.flatMap((item) => {
        const parsed = parsePlanStep(item);
        return parsed ? [parsed] : [];
      })
    : [];
  try {
    validatePlan(plan);
  } catch {
    return {
      version: 1,
      ...(goal ? { goal } : {}),
      plan: [],
      ...(typeof input.updatedAt === "string"
        ? { updatedAt: input.updatedAt }
        : {}),
    };
  }
  return {
    version: 1,
    ...(goal ? { goal } : {}),
    plan,
    ...(typeof input.updatedAt === "string"
      ? { updatedAt: input.updatedAt }
      : {}),
  };
}

function parseGoal(value: unknown): AtevaGoal | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (
    typeof input.objective !== "string" ||
    !input.objective.trim() ||
    input.objective.length > MAX_OBJECTIVE_LENGTH ||
    (input.status !== "active" && input.status !== "completed") ||
    typeof input.createdAt !== "string" ||
    typeof input.updatedAt !== "string"
  ) {
    return undefined;
  }
  return {
    objective: input.objective.trim(),
    status: input.status,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

function parsePlanStep(value: unknown): AtevaPlanStep | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (
    typeof input.step !== "string" ||
    !input.step.trim() ||
    input.step.length > MAX_STEP_LENGTH ||
    typeof input.status !== "string" ||
    !PLAN_STATUSES.has(input.status as AtevaPlanStepStatus)
  ) {
    return undefined;
  }
  return {
    step: input.step.trim(),
    status: input.status as AtevaPlanStepStatus,
  };
}

function validatePlan(steps: readonly AtevaPlanStep[]): AtevaPlanStep[] {
  if (steps.length === 0 || steps.length > MAX_PLAN_STEPS) {
    throw new Error(`A plan must contain between 1 and ${MAX_PLAN_STEPS} steps.`);
  }
  let inProgress = 0;
  const plan = steps.map((item, index) => {
    const step = requireText(
      item.step,
      `Plan step ${index + 1}`,
      MAX_STEP_LENGTH,
    );
    if (!PLAN_STATUSES.has(item.status)) {
      throw new Error(`Unsupported plan step status: ${String(item.status)}`);
    }
    if (item.status === "in_progress") inProgress += 1;
    return { step, status: item.status };
  });
  if (inProgress > 1) {
    throw new Error("A plan may have at most one in_progress step.");
  }
  return plan;
}

function requireText(value: string, label: string, maximum: number): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} must not be empty.`);
  if (normalized.length > maximum) {
    throw new Error(`${label} must be at most ${maximum} characters.`);
  }
  return normalized;
}
