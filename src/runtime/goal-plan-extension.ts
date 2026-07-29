import {
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  ATEVA_GOAL_PLAN_ENTRY_TYPE,
  appendGoalPlanSystemPrompt,
  applyGoalPlanMutation,
  emptyGoalPlanState,
  formatGoalPlanState,
  readGoalPlanState,
  type AtevaGoalPlanMutation,
  type AtevaGoalPlanState,
  type AtevaPlanStep,
  type AtevaPlanStepStatus,
} from "./goal-plan.js";

const PlanStepParameters = Type.Object(
  {
    step: Type.String({ minLength: 1, maxLength: 2_000 }),
    status: Type.Union([
      Type.Literal("pending"),
      Type.Literal("in_progress"),
      Type.Literal("completed"),
    ]),
  },
  { additionalProperties: false },
);

const GoalPlanParameters = Type.Object(
  {
    action: Type.Union([
      Type.Literal("set_goal"),
      Type.Literal("complete_goal"),
      Type.Literal("clear_goal"),
      Type.Literal("set_plan"),
      Type.Literal("update_step"),
      Type.Literal("clear_plan"),
    ]),
    objective: Type.Optional(Type.String({ minLength: 1, maxLength: 8_000 })),
    steps: Type.Optional(Type.Array(PlanStepParameters, { minItems: 1, maxItems: 64 })),
    stepNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
    status: Type.Optional(
      Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
      ]),
    ),
  },
  { additionalProperties: false },
);

export function createAtevaGoalPlanExtension(): InlineExtension {
  return {
    name: "ateva-goal-plan",
    factory: registerGoalPlanExtension,
  };
}

function registerGoalPlanExtension(pi: ExtensionAPI): void {
  let state = emptyGoalPlanState();

  const persist = (mutation: AtevaGoalPlanMutation): AtevaGoalPlanState => {
    state = applyGoalPlanMutation(state, mutation);
    pi.appendEntry(ATEVA_GOAL_PLAN_ENTRY_TYPE, state);
    return state;
  };

  pi.registerTool(
    defineTool({
      name: "ateva_update_plan",
      label: "ATEVA Goal Plan",
      description:
        "Create and update the session-scoped ATEVA goal and execution plan. Keep at most one step in_progress and complete every step before completing the goal.",
      promptSnippet:
        "Use ateva_update_plan to publish and maintain the active goal's execution plan.",
      promptGuidelines: [
        "Call set_plan before beginning multi-step implementation for an active ATEVA goal.",
        "Update step status as work advances; at most one step may be in_progress.",
      ],
      parameters: GoalPlanParameters,
      executionMode: "sequential",
      async execute(_toolCallId, params) {
        const next = persist(parseToolMutation(params));
        return {
          content: [{ type: "text", text: formatGoalPlanState(next) }],
          details: next,
        };
      },
    }),
  );

  pi.registerCommand("goal", {
    description: "Show or manage the session goal: /goal [objective|complete|clear]",
    handler: async (args, context) => {
      state = stateFromContext(context);
      const normalized = args.trim();
      if (!normalized || normalized.toLowerCase() === "show") {
        context.ui.notify(formatGoalPlanState(state), state.goal ? "info" : "warning");
        return;
      }
      if (normalized.toLowerCase() === "clear") {
        context.ui.notify(
          formatGoalPlanState(persist({ action: "clear_goal" })),
          "info",
        );
        return;
      }
      if (normalized.toLowerCase() === "complete") {
        context.ui.notify(
          formatGoalPlanState(persist({ action: "complete_goal" })),
          "info",
        );
        return;
      }
      const objective = normalized.toLowerCase().startsWith("set ")
        ? normalized.slice(4).trim()
        : normalized;
      context.ui.notify(
        formatGoalPlanState(persist({ action: "set_goal", objective })),
        "info",
      );
    },
  });

  pi.registerCommand("plan", {
    description: "Create, show, set, or clear the active goal plan",
    handler: async (args, context) => {
      state = stateFromContext(context);
      await handlePlanCommand(pi, args, context, state, persist);
    },
  });

  pi.on("session_start", async (_event, context) => {
    state = stateFromContext(context);
    const activeTools = pi.getActiveTools();
    if (!activeTools.includes("ateva_update_plan")) {
      pi.setActiveTools([...activeTools, "ateva_update_plan"]);
    }
  });

  pi.on("before_agent_start", async (event, context) => {
    state = stateFromContext(context);
    return {
      systemPrompt: appendGoalPlanSystemPrompt(event.systemPrompt, state),
    };
  });
}

async function handlePlanCommand(
  pi: ExtensionAPI,
  rawArguments: string,
  context: ExtensionCommandContext,
  state: AtevaGoalPlanState,
  persist: (mutation: AtevaGoalPlanMutation) => AtevaGoalPlanState,
): Promise<void> {
  const normalized = rawArguments.trim();
  const lower = normalized.toLowerCase();
  if (lower === "show" || (normalized === "" && state.plan.length > 0)) {
    context.ui.notify(formatGoalPlanState(state), state.goal ? "info" : "warning");
    return;
  }
  if (lower === "clear") {
    context.ui.notify(
      formatGoalPlanState(persist({ action: "clear_plan" })),
      "info",
    );
    return;
  }
  if (lower.startsWith("set ")) {
    const steps = parseManualPlan(normalized.slice(4));
    context.ui.notify(
      formatGoalPlanState(persist({ action: "set_plan", steps })),
      "info",
    );
    return;
  }
  if (!state.goal) {
    context.ui.notify(
      "No active goal. Set one with /goal <objective> before creating a plan.",
      "warning",
    );
    return;
  }

  const guidance = lower.startsWith("create ")
    ? normalized.slice(7).trim()
    : normalized;
  pi.sendUserMessage(createPlanningPrompt(state, guidance));
}

export function createPlanningPrompt(
  state: AtevaGoalPlanState,
  guidance = "",
): string {
  if (!state.goal) throw new Error("No active ATEVA goal exists.");
  return [
    "Create or refresh an actionable execution plan for the active ATEVA goal.",
    "This is a planning turn: inspect context as needed, but do not modify project files.",
    "Before your final response, call ateva_update_plan with action=set_plan and concise, verifiable steps. Set at most one step to in_progress.",
    guidance ? `Additional planning guidance: ${guidance}` : "",
  ].filter(Boolean).join("\n");
}

export function parseManualPlan(input: string): AtevaPlanStep[] {
  const steps = input
    .split(/[|;\n]/u)
    .map((step) => step.trim())
    .filter(Boolean);
  if (steps.length === 0) {
    throw new Error("Usage: /plan set <step 1> | <step 2>");
  }
  return steps.map((step, index) => ({
    step,
    status: index === 0 ? "in_progress" : "pending",
  }));
}

function stateFromContext(context: ExtensionContext): AtevaGoalPlanState {
  return readGoalPlanState(context.sessionManager.getBranch());
}

function parseToolMutation(
  params: {
    action:
      | "set_goal"
      | "complete_goal"
      | "clear_goal"
      | "set_plan"
      | "update_step"
      | "clear_plan";
    objective?: string;
    steps?: Array<{ step: string; status: AtevaPlanStepStatus }>;
    stepNumber?: number;
    status?: AtevaPlanStepStatus;
  },
): AtevaGoalPlanMutation {
  switch (params.action) {
    case "set_goal":
      if (!params.objective) throw new Error("set_goal requires objective.");
      return { action: "set_goal", objective: params.objective };
    case "set_plan":
      if (!params.steps) throw new Error("set_plan requires steps.");
      return { action: "set_plan", steps: params.steps };
    case "update_step":
      if (params.stepNumber === undefined || params.status === undefined) {
        throw new Error("update_step requires stepNumber and status.");
      }
      return {
        action: "update_step",
        stepNumber: params.stepNumber,
        status: params.status,
      };
    case "complete_goal":
    case "clear_goal":
    case "clear_plan":
      return { action: params.action };
  }
}
