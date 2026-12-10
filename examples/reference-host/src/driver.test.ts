import { afterEach, describe, expect, it, vi } from "vitest";

import type { ToolDefinition, ToolResult } from "@aicoo/sharedos-contracts";
import type { RuntimeTurnRequest } from "@aicoo/sharedos-runtime";

import { AnthropicTurnDriver } from "./driver.js";

const now = "2026-11-21T00:00:00.000Z";
const owner = { kind: "human", userId: "alice" } as const;
const agent = { kind: "agent", agentId: "alice-assistant" } as const;

const read: ToolDefinition = {
  name: "files.read",
  description: "Read one file",
  namespace: "files",
  source: "sharedos",
  readWrite: "read",
  inputSchema: { type: "object" },
  requiredCapability: { resource: { namespace: "files", path: [], owner }, action: "read" },
};

function request(): RuntimeTurnRequest {
  return {
    version: "1",
    executionId: "exec-1",
    agent,
    message: {
      version: "1",
      id: "msg-1",
      sender: { kind: "agent", agentId: "bob-assistant" },
      receiver: agent,
      purpose: "atlas-status",
      payload: { text: "When does Atlas ship, and what is blocking it?" },
      traceId: "trace-1",
      createdAt: now,
    },
    tools: [read],
    context: {
      actor: agent,
      owner,
      namespaceId: "reference-host",
      purpose: "atlas-status",
      traceId: "trace-1",
      now,
      reach: { status: "computed", reach: [] },
    },
  };
}

function succeeded(callId: string): ToolResult {
  return {
    callId,
    tool: "files.read",
    status: "succeeded",
    output: "Ships in March.",
    completedAt: now,
  };
}

function denied(callId: string): ToolResult {
  return {
    callId,
    tool: "files.read",
    status: "denied",
    error: { code: "not_authorized", message: "no grant covers this path" },
    completedAt: now,
  };
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly text?: string;
}

/** Answers each model request from `replies`, and keeps every request body sent. */
function modelReplies(replies: readonly Reply[]): Array<Record<string, unknown>> {
  const queue = [...replies];
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const reply = queue.shift();
      if (reply === undefined) {
        throw new Error("the driver asked the model more often than the test answered");
      }
      return {
        ok: reply.status < 400,
        status: reply.status,
        json: async () => reply.body,
        text: async () => reply.text ?? JSON.stringify(reply.body),
      };
    }),
  );
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AnthropicTurnDriver", () => {
  it("runs every tool_use of a reply, one decision each, and answers them in one user turn", async () => {
    const sent = modelReplies([
      {
        status: 200,
        body: {
          content: [
            { type: "text", text: "Let me check both files." },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "files.read",
              input: { path: ["Work", "Projects", "atlas", "status.md"] },
            },
            {
              type: "tool_use",
              id: "toolu_2",
              name: "files.read",
              input: { path: ["Work", "Projects", "atlas", "roadmap.md"] },
            },
          ],
        },
      },
      { status: 200, body: { content: [{ type: "text", text: "Atlas ships in March." }] } },
    ]);
    const session = await new AnthropicTurnDriver("test-key").open(request());
    const signal = new AbortController().signal;

    const first = await session.next({ type: "start" }, signal);
    expect(first).toMatchObject({
      type: "tool_call",
      call: { id: "toolu_1", tool: "files.read", traceId: "trace-1" },
    });

    // The second call of the reply is the loop's next decision, not a new
    // request to the model: nothing is answered until everything was asked for.
    const second = await session.next(
      { type: "tool_result", result: succeeded("toolu_1") },
      signal,
    );
    expect(second).toMatchObject({
      type: "tool_call",
      call: { id: "toolu_2", tool: "files.read" },
    });
    expect(sent).toHaveLength(1);

    const third = await session.next({ type: "tool_result", result: denied("toolu_2") }, signal);
    expect(third).toEqual({ type: "complete", output: { answer: "Atlas ships in March." } });
    expect(sent).toHaveLength(2);

    const messages = sent[1]?.["messages"] as Array<{ role: string; content: unknown }>;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect((messages[1]?.content as Array<{ type: string }>).map((block) => block.type)).toEqual([
      "text",
      "tool_use",
      "tool_use",
    ]);
    // Both results, in the order the model asked, and the denial flagged.
    expect(
      (messages[2]?.content as Array<{ tool_use_id: string; is_error: boolean }>).map((block) => [
        block.tool_use_id,
        block.is_error,
      ]),
    ).toEqual([
      ["toolu_1", false],
      ["toolu_2", true],
    ]);
  });

  it("answers one tool_use with one result, as before", async () => {
    const sent = modelReplies([
      {
        status: 200,
        body: {
          content: [
            { type: "tool_use", id: "toolu_3", name: "files.read", input: { path: ["status.md"] } },
          ],
        },
      },
      { status: 200, body: { content: [{ type: "text", text: "Blocked on review." }] } },
    ]);
    const session = await new AnthropicTurnDriver("test-key").open(request());
    const signal = new AbortController().signal;

    const call = await session.next({ type: "start" }, signal);
    expect(call).toMatchObject({ type: "tool_call", call: { id: "toolu_3" } });

    const answer = await session.next(
      { type: "tool_result", result: succeeded("toolu_3") },
      signal,
    );
    expect(answer).toEqual({ type: "complete", output: { answer: "Blocked on review." } });
    expect(sent).toHaveLength(2);

    const messages = sent[1]?.["messages"] as Array<{ role: string; content: unknown }>;
    expect(messages).toHaveLength(3);
    expect(
      (messages[2]?.content as Array<{ tool_use_id: string }>).map((block) => block.tool_use_id),
    ).toEqual(["toolu_3"]);
  });

  it("reports the provider's own words when it rejects a request", async () => {
    modelReplies([
      {
        status: 400,
        text: JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "tool_use ids were found without tool_result blocks immediately after",
          },
        }),
      },
    ]);
    const session = await new AnthropicTurnDriver("test-key").open(request());

    const decision = await session.next({ type: "start" }, new AbortController().signal);
    expect(decision).toMatchObject({ type: "fail", error: { code: "model_error" } });
    const message = (decision as { error: { message: string } }).error.message;
    expect(message).toContain("HTTP 400");
    expect(message).toContain("without tool_result blocks");
  });
});
