import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { deleteSessionFromCenter } from "../../src/cli/pi-extension.js";

describe("session center deletion", () => {
  it("starts a replacement before deleting the active session", async () => {
    const events: string[] = [];
    const notifications: Array<[string, string | undefined]> = [];
    const sessions = {
      delete: vi.fn(async () => {
        events.push("delete");
        return true;
      }),
    };
    const context = {
      sessionManager: { getSessionId: () => "current" },
      ui: { notify: (message: string, type?: string) => notifications.push([message, type]) },
      newSession: vi.fn(async (options?: {
        withSession?: (replacement: ExtensionCommandContext) => Promise<void>;
      }) => {
        events.push("new");
        await options?.withSession?.({
          ui: {
            notify: (message: string, type?: string) => notifications.push([message, type]),
          },
        } as unknown as ExtensionCommandContext);
        return { cancelled: false };
      }),
    } as unknown as Pick<
      ExtensionCommandContext,
      "newSession" | "sessionManager" | "ui"
    >;

    const result = await deleteSessionFromCenter(
      sessions,
      { id: "current", title: "Current chat" },
      context,
    );

    expect(result).toBe("replaced");
    expect(events).toEqual(["new", "delete"]);
    expect(sessions.delete).toHaveBeenCalledWith("current");
    expect(notifications).toContainEqual([
      "Deleted Current chat. Started a new conversation.",
      "info",
    ]);
  });

  it("leaves the active session intact when replacement is cancelled", async () => {
    const sessions = { delete: vi.fn(async () => true) };
    const context = {
      sessionManager: { getSessionId: () => "current" },
      ui: { notify: vi.fn() },
      newSession: vi.fn(async () => ({ cancelled: true })),
    } as unknown as Pick<
      ExtensionCommandContext,
      "newSession" | "sessionManager" | "ui"
    >;

    await expect(
      deleteSessionFromCenter(
        sessions,
        { id: "current", title: "Current chat" },
        context,
      ),
    ).resolves.toBe("cancelled");
    expect(sessions.delete).not.toHaveBeenCalled();
  });
});
