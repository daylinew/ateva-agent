export type AtevaSessionEvent =
  | { type: "ateva.session.started"; sessionId: string; agentId: string; model?: string }
  | { type: "ateva.session.notice"; sessionId: string; message: string }
  | { type: "ateva.message.delta"; sessionId: string; text: string }
  | { type: "ateva.tool.started"; sessionId: string; toolCallId: string; toolName: string; input: unknown }
  | {
      type: "ateva.tool.updated";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      partialResult: unknown;
    }
  | {
      type: "ateva.tool.completed";
      sessionId: string;
      toolCallId: string;
      toolName: string;
      isError: boolean;
      result: unknown;
    }
  | { type: "ateva.session.completed"; sessionId: string; output: string }
  | { type: "ateva.session.failed"; sessionId: string; message: string };

export type AtevaSessionEventListener = (event: AtevaSessionEvent) => void;
