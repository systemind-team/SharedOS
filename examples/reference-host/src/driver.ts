/**
 * The model side of the integration: an `AgentTurnDriver` that speaks the
 * Anthropic Messages API. SharedOS hands the driver a filtered tool catalog
 * and re-authorises every call it makes, so the driver never sees grants.
 *
 * Set ANTHROPIC_API_KEY to run against a live model; otherwise a deterministic
 * planner drives the same interface so the demo stays reproducible.
 */
import { randomUUID } from "node:crypto";

import type { JsonObject, ToolDefinition } from "@aicoo/sharedos-contracts";
import { hashJson } from "@aicoo/sharedos-core";
import type {
  AgentTurnDecision,
  AgentTurnDriver,
  AgentTurnInput,
  RuntimeTurnRequest,
  AgentTurnSession,
} from "@aicoo/sharedos-runtime";

const SYSTEM = [
  "You answer using ONLY what the provided tools return.",
  "Search before answering. Never answer from memory.",
  "If a tool is denied, say what you could not reach; do not guess around it.",
].join(" ");

export class AnthropicTurnDriver implements AgentTurnDriver {
  constructor(
    private readonly apiKey: string,
    private readonly model = "claude-sonnet-5",
  ) {}

  async open(request: RuntimeTurnRequest): Promise<AgentTurnSession> {
    const tools = request.tools.map(toAnthropicTool);
    const prompt = JSON.stringify(request.message.payload);
    const messages: Array<Record<string, unknown>> = [{ role: "user", content: prompt }];
    // A reply may ask for several tools at once. The loop takes one call per
    // decision, so every `tool_use` block the model sent waits here and is
    // returned on its own turn of the loop; the reply's text blocks are already
    // in `messages`, so nothing the model said is dropped either.
    const pending: Array<{ id: string; name: string; input: JsonObject }> = [];
    // What those calls answered, held until the last one is done. The API takes
    // the results of one reply in a single user turn, and a `tool_use` left
    // without its `tool_result` is a 400 on the next request.
    const results: Array<Record<string, unknown>> = [];

    const decide = (use: { id: string; name: string; input: JsonObject }): AgentTurnDecision => ({
      type: "tool_call",
      call: {
        id: use.id,
        tool: use.name,
        arguments: use.input,
        traceId: request.context.traceId,
        requestedAt: new Date().toISOString(),
      },
    });

    return {
      // What the model is told before it answers, hashed in the shape every
      // SharedOS seat uses. The loop states it for the record once `open`
      // returns, so a turn cancelled in its first request still says what it
      // was asked.
      promptHash: await hashJson({ instructions: SYSTEM, prompt }),
      next: async (input: AgentTurnInput, signal: AbortSignal): Promise<AgentTurnDecision> => {
        if (input.type === "tool_result") {
          results.push({
            type: "tool_result",
            tool_use_id: input.result.callId,
            is_error: input.result.status !== "succeeded",
            content: JSON.stringify(
              input.result.status === "succeeded" ? input.result.output : input.result.error,
            ),
          });
          // The rest of the reply's calls are still owed their own decision,
          // each authorized through the envelope exactly as the first was.
          const queued = pending.shift();
          if (queued !== undefined) {
            return decide(queued);
          }
        }
        if (results.length > 0) {
          // Every call this reply asked for is answered, so the results go
          // back together, in the order the model asked for them.
          messages.push({ role: "user", content: results.splice(0, results.length) });
        }

        const response = await fetch(
          `${process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com"}/v1/messages`,
          {
            method: "POST",
            signal,
            headers: {
              "content-type": "application/json",
              "x-api-key": this.apiKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: this.model,
              max_tokens: 1024,
              system: SYSTEM,
              tools,
              messages,
            }),
          },
        );

        if (!response.ok) {
          // The provider's own words: a 400 says which tool_use had no
          // tool_result, and `HTTP 400` alone says nothing at all.
          const detail = await response.text().catch(() => "");
          return {
            type: "fail",
            error: {
              code: "model_error",
              message:
                detail === "" ? `HTTP ${response.status}` : `HTTP ${response.status}: ${detail}`,
            },
          };
        }

        const payload = (await response.json()) as {
          content: Array<{
            type: string;
            text?: string;
            id?: string;
            name?: string;
            input?: JsonObject;
          }>;
        };
        messages.push({ role: "assistant", content: payload.content });

        const uses = payload.content.filter((block) => block.type === "tool_use");
        for (const use of uses) {
          if (use.name !== undefined) {
            pending.push({ id: use.id ?? randomUUID(), name: use.name, input: use.input ?? {} });
          }
        }
        const queued = pending.shift();
        if (queued !== undefined) {
          return decide(queued);
        }

        const text = payload.content
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("");
        return { type: "complete", output: { answer: text } };
      },
    };
  }
}

/** A scripted stand-in with the same decision surface, for runs without a key. */
export class ScriptedTurnDriver implements AgentTurnDriver {
  constructor(private readonly plan: ReadonlyArray<{ tool: string; arguments: JsonObject }>) {}

  async open(request: RuntimeTurnRequest): Promise<AgentTurnSession> {
    const visible = new Set(request.tools.map((tool) => tool.name));
    const observations: unknown[] = [];
    let index = 0;

    return {
      next: async (input: AgentTurnInput): Promise<AgentTurnDecision> => {
        if (input.type === "tool_result") {
          observations.push(
            input.result.status === "succeeded"
              ? { tool: input.result.tool, output: input.result.output }
              : { tool: input.result.tool, denied: input.result.error.code },
          );
        }

        while (index < this.plan.length) {
          const step = this.plan[index];
          index += 1;
          if (step === undefined) break;
          if (!visible.has(step.tool)) {
            observations.push({ tool: step.tool, notVisible: true });
            continue;
          }
          return {
            type: "tool_call",
            call: {
              id: randomUUID(),
              tool: step.tool,
              arguments: step.arguments,
              traceId: request.context.traceId,
              requestedAt: new Date().toISOString(),
            },
          };
        }

        return { type: "complete", output: { observations: observations as never } };
      },
    };
  }
}

function toAnthropicTool(tool: ToolDefinition): Record<string, unknown> {
  return { name: tool.name, description: tool.description, input_schema: tool.inputSchema };
}
