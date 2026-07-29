import { describe, expect, it } from "vitest";

import {
  ATEVA_GOAL_PLAN_ENTRY_TYPE,
  appendGoalPlanSystemPrompt,
  applyGoalPlanMutation,
  emptyGoalPlanState,
  formatGoalPlanState,
  readGoalPlanState,
} from "../../src/runtime/goal-plan.js";

describe("ATEVA goal and plan state", () => {
  it("persists an active goal and advances a valid plan to completion", () => {
    const clock = new Date("2026-07-28T08:00:00.000Z");
    const goal = applyGoalPlanMutation(
      emptyGoalPlanState(),
      { action: "set_goal", objective: "Add safe goal and plan support" },
      clock,
    );
    const planned = applyGoalPlanMutation(goal, {
      action: "set_plan",
      steps: [
        { step: "Inspect the runtime", status: "completed" },
        { step: "Implement the feature", status: "in_progress" },
        { step: "Run verification", status: "pending" },
      ],
    });
    const implementationDone = applyGoalPlanMutation(planned, {
      action: "update_step",
      stepNumber: 2,
      status: "completed",
    });
    const verifying = applyGoalPlanMutation(implementationDone, {
      action: "update_step",
      stepNumber: 3,
      status: "in_progress",
    });
    const verified = applyGoalPlanMutation(verifying, {
      action: "update_step",
      stepNumber: 3,
      status: "completed",
    });
    const completed = applyGoalPlanMutation(verified, {
      action: "complete_goal",
    });

    expect(completed.goal?.status).toBe("completed");
    expect(formatGoalPlanState(completed)).toContain(
      "3. [x] Run verification (completed)",
    );
    expect(
      readGoalPlanState([
        {
          type: "custom",
          customType: ATEVA_GOAL_PLAN_ENTRY_TYPE,
          data: completed,
        },
      ]),
    ).toEqual(completed);
  });

  it("rejects ambiguous progress and premature goal completion", () => {
    const goal = applyGoalPlanMutation(emptyGoalPlanState(), {
      action: "set_goal",
      objective: "Keep plan invariants",
    });

    expect(() =>
      applyGoalPlanMutation(goal, {
        action: "set_plan",
        steps: [
          { step: "One", status: "in_progress" },
          { step: "Two", status: "in_progress" },
        ],
      }),
    ).toThrow("at most one in_progress");

    const planned = applyGoalPlanMutation(goal, {
      action: "set_plan",
      steps: [{ step: "One", status: "pending" }],
    });
    expect(() =>
      applyGoalPlanMutation(planned, { action: "complete_goal" }),
    ).toThrow("Complete every plan step");
  });

  it("injects the active goal and plan without changing sessions that have no goal", () => {
    expect(appendGoalPlanSystemPrompt("BASE", emptyGoalPlanState())).toBe("BASE");

    const goal = applyGoalPlanMutation(emptyGoalPlanState(), {
      action: "set_goal",
      objective: "Use MCP and Skills",
    });
    const planned = applyGoalPlanMutation(goal, {
      action: "set_plan",
      steps: [{ step: "Verify discovery", status: "in_progress" }],
    });
    const prompt = appendGoalPlanSystemPrompt("BASE", planned);

    expect(prompt).toContain("<ateva_goal>");
    expect(prompt).toContain("objective: Use MCP and Skills");
    expect(prompt).toContain("1. [in_progress] Verify discovery");
    expect(prompt).toContain("ateva_update_plan");
  });
});
