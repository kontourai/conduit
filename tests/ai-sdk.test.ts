import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AiSdkToolDeniedError,
  aiSdkCapabilities,
  createAiSdkAdapter,
  createAiSdkLoopCallbacks,
  type AiSdkLoopCallbacks,
  type AiSdkStepContentPart,
  type AiSdkToolCallEvent,
} from "../src/ai-sdk.js";
import {
  normalizeCapabilities,
  probeHostConformance,
  type LifecycleEvent,
  type LifecycleOutcome,
} from "../src/index.js";

interface ScriptedToolCall { toolName: string; toolCallId: string; input: unknown }
type FakeTool = { description?: string; execute?: (input: unknown, options: { toolCallId: string; messages: unknown[] }) => unknown };

/**
 * A scripted stand-in for the AI SDK tool loop. It follows the `ai@6` runtime
 * order: `prepareStep` before each model call, tool `execute` through the
 * SDK's `executeTool` rules (an async iterable's last value is the final
 * result, a throw becomes a `tool-error` part), `onStepFinish` after each step,
 * and `onFinish` once the model stops calling tools. `carryForward` models
 * `ai@7`, where a `system` override carries forward to later steps.
 */
async function runScriptedLoop(options: {
  callbacks: AiSdkLoopCallbacks;
  system: string | undefined;
  tools: Readonly<Record<string, FakeTool>>;
  turns: readonly (readonly ScriptedToolCall[])[];
  carryForward?: boolean;
}) {
  const tools = options.callbacks.wrapTools(options.tools);
  const systems: unknown[] = [];
  const preliminary: unknown[] = [];
  const steps: { content: AiSdkStepContentPart[] }[] = [];
  let system: unknown = options.system;
  for (const [stepNumber, calls] of options.turns.entries()) {
    const prepared = await options.callbacks.prepareStep({ stepNumber, steps, messages: [], model: {}, experimental_context: undefined } as { stepNumber: number });
    const stepSystem = prepared?.system ?? (options.carryForward ? system : options.system);
    if (options.carryForward) system = stepSystem;
    systems.push(stepSystem);
    const content: AiSdkStepContentPart[] = [];
    for (const call of calls) {
      content.push({ type: "tool-call", ...call });
      const execute = tools[call.toolName]?.execute;
      if (!execute) continue;
      try {
        const result = execute(call.input, { toolCallId: call.toolCallId, messages: [] });
        let output: unknown;
        if (result != null && typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
          for await (const value of result as AsyncIterable<unknown>) {
            preliminary.push(value);
            output = value;
          }
        } else {
          output = await result;
        }
        content.push({ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output } as AiSdkStepContentPart);
      } catch (error) {
        content.push({ type: "tool-error", toolCallId: call.toolCallId, toolName: call.toolName, error });
      }
    }
    const step = { stepNumber, content };
    steps.push(step);
    await options.callbacks.onStepFinish(step);
  }
  await options.callbacks.onFinish({ steps, finishReason: "stop" });
  return { systems, steps, preliminary };
}

const bridge = { applyOutcome: (_event: LifecycleEvent, outcome: LifecycleOutcome) => outcome };

describe("AI SDK host profile", () => {
  it("passes common conformance with a caller-owned framework bridge", async () => {
    const adapter = createAiSdkAdapter({ ...bridge, installAsset: () => {} });
    assert.equal(adapter.id, "ai-sdk");
    assert.ok((await probeHostConformance(adapter)).every(result => result.status === "pass"));
    const normalized = normalizeCapabilities(aiSdkCapabilities);
    assert.deepEqual(normalized.lifecycle, {
      "session-start": "approximated",
      "before-model": "native",
      "before-tool": "approximated",
      "after-tool": "approximated",
      stop: "native",
    });
    assert.deepEqual(normalized.influence["before-tool"], { decision: "approximated", contextInjection: "unavailable" });
    assert.deepEqual(normalized.influence["before-model"], { decision: "unavailable", contextInjection: "native" });
    assert.deepEqual(normalized.influence["session-start"], { decision: "unavailable", contextInjection: "approximated" });
    assert.deepEqual(normalized.influence.stop, { decision: "unavailable", contextInjection: "unavailable" });
    assert.deepEqual(normalized.install, {
      skill: "approximated", agent: "approximated", hook: "unavailable",
      prompt: "native", command: "unavailable", context: "native",
    });
  });

  it("binds session, model context, tool denial, tool results, and completion through one loop run", async () => {
    const observed: string[] = [];
    const executed: string[] = [];
    const outcomes = new Map<string, LifecycleOutcome>([
      ["session-start", { decision: "allow", modelContext: "session context" }],
      ["before-model", { decision: "allow", modelContext: "step context" }],
    ]);
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "ai-sdk-session",
      system: "base prompt",
      evaluate(event) {
        assert.equal(event.sessionId, "ai-sdk-session");
        observed.push(event.phase);
        if (event.phase === "before-tool") {
          const call = event.context?.hostEvent as AiSdkToolCallEvent;
          observed.push(`${call.toolName}:${call.toolCallId}`);
          if (call.toolName === "shell") return { decision: "deny", reason: "exact deny reason" };
        }
        return outcomes.get(event.phase) ?? { decision: "observe" };
      },
    });
    const run = await runScriptedLoop({
      callbacks,
      system: "base prompt",
      tools: {
        read: { execute: async input => { executed.push("read"); return { read: input }; } },
        shell: { execute: () => { executed.push("shell"); return "ran"; } },
      },
      turns: [
        [{ toolName: "read", toolCallId: "call-1", input: { path: "a" } }, { toolName: "shell", toolCallId: "call-2", input: { cmd: "x" } }],
        [],
      ],
    });

    assert.deepEqual(executed, ["read"]);
    assert.deepEqual(run.systems, [
      "base prompt\n\nsession context\n\nstep context",
      "base prompt\n\nsession context\n\nstep context",
    ]);
    const denied = run.steps[0].content.find(part => part.type === "tool-error");
    assert.ok(denied?.error instanceof AiSdkToolDeniedError);
    assert.equal(denied.error.message, "exact deny reason");
    assert.equal(denied.error.reason, "exact deny reason");
    assert.equal(denied.error.toolName, "shell");
    assert.equal(denied.error.toolCallId, "call-2");
    assert.equal(denied.error.code, "AI_SDK_TOOL_DENIED");
    assert.deepEqual(observed, [
      "session-start",
      "before-model",
      "before-tool", "read:call-1",
      "before-tool", "shell:call-2",
      // Only the call that ran has an after-tool event.
      "after-tool",
      "before-model",
      "stop",
    ]);
  });

  it("rebuilds each step's system so context neither accumulates nor lingers when overrides carry forward", async () => {
    const stepContexts = ["first", undefined, "third", undefined];
    let step = 0;
    const evaluate = (event: LifecycleEvent): LifecycleOutcome =>
      event.phase === "before-model"
        ? { decision: "allow", modelContext: stepContexts[step++] }
        : { decision: "observe" };
    for (const system of ["base", undefined]) {
      step = 0;
      const run = await runScriptedLoop({
        callbacks: createAiSdkLoopCallbacks({ adapter: createAiSdkAdapter(bridge), sessionId: "s", system, evaluate }),
        system,
        tools: {},
        turns: [[], [], [], []],
        carryForward: true,
      });
      assert.deepEqual(
        run.systems,
        system === "base"
          ? ["base\n\nfirst", "base", "base\n\nthird", "base"]
          // An empty array is "no system message" in ai@6 and ai@7 alike.
          : ["first", [], "third", []],
      );
    }
  });

  it("drops influence the AI SDK cannot apply instead of claiming it", async () => {
    const executed: string[] = [];
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "s",
      system: "base",
      evaluate(event) {
        // Deny and inject everywhere; only before-tool denial and model
        // context at session-start and before-model can take effect.
        return { decision: "deny", reason: `deny ${event.phase}`, modelContext: event.phase === "before-tool" ? "tool context" : `${event.phase} context` };
      },
    });
    const run = await runScriptedLoop({
      callbacks,
      system: "base",
      tools: { read: { execute: () => { executed.push("read"); return "ok"; } } },
      turns: [[{ toolName: "read", toolCallId: "c1", input: {} }], []],
    });
    assert.deepEqual(executed, []);
    assert.deepEqual(run.systems, [
      "base\n\nsession-start context\n\nbefore-model context",
      "base\n\nsession-start context\n\nbefore-model context",
    ]);
    const projected = await createAiSdkAdapter(bridge).project(
      { phase: "before-tool", sessionId: "s" },
      { decision: "deny", reason: "r", modelContext: "tool context" },
    );
    assert.equal(projected.modelContext, undefined);
    for (const phase of ["session-start", "before-model", "after-tool", "stop"] as const) {
      const outcome = await createAiSdkAdapter(bridge).project({ phase, sessionId: "s" }, { decision: "deny", reason: "r" });
      assert.equal(outcome.decision, "observe", phase);
    }
  });

  it("evaluates before-tool before execute runs and keeps the tool's own this and options", async () => {
    const order: string[] = [];
    const tool = {
      description: "kept",
      label: "tool-this",
      execute(this: { label: string }, input: unknown, options: { toolCallId: string }) {
        order.push(`execute:${this.label}:${options.toolCallId}:${JSON.stringify(input)}`);
        return "done";
      },
    };
    const providerTool = { type: "provider", id: "web_search" };
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "s",
      system: undefined,
      evaluate(event) {
        order.push(`evaluate:${event.phase}`);
        return { decision: "allow" };
      },
    });
    const wrapped = callbacks.wrapTools({ tool, providerTool });
    // Tools without an execute (provider-executed or client-side) are untouched.
    assert.equal(wrapped.providerTool, providerTool);
    assert.equal(wrapped.tool.description, "kept");
    assert.notEqual(wrapped.tool.execute, tool.execute);
    assert.equal(await wrapped.tool.execute({ a: 1 }, { toolCallId: "c9" }), "done");
    assert.deepEqual(order, ["evaluate:before-tool", 'execute:tool-this:c9:{"a":1}']);
  });

  it("keeps streaming tools streaming and resolves other iterables to their final value", async () => {
    async function* streaming() { yield "partial"; yield "final"; }
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "s",
      system: undefined,
      evaluate: () => ({ decision: "allow" }),
    });
    const run = await runScriptedLoop({
      callbacks,
      system: undefined,
      tools: {
        streaming: { execute: streaming },
        iterable: { execute: () => streaming() },
      },
      turns: [[
        { toolName: "streaming", toolCallId: "s1", input: {} },
        { toolName: "iterable", toolCallId: "i1", input: {} },
      ]],
    });
    assert.deepEqual(run.preliminary, ["partial", "final"]);
    assert.deepEqual(
      run.steps[0].content.filter(part => part.type === "tool-result").map(part => (part as { output?: unknown }).output),
      ["final", "final"],
    );
  });

  it("denies a streaming tool before it yields anything", async () => {
    let started = false;
    async function* streaming() { started = true; yield "never"; }
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "s",
      system: undefined,
      evaluate: event => event.phase === "before-tool" ? { decision: "deny" } : { decision: "observe" },
    });
    const run = await runScriptedLoop({
      callbacks,
      system: undefined,
      tools: { streaming: { execute: streaming } },
      turns: [[{ toolName: "streaming", toolCallId: "s1", input: {} }]],
    });
    assert.equal(started, false);
    assert.deepEqual(run.preliminary, []);
    const error = run.steps[0].content.find(part => part.type === "tool-error")?.error;
    assert.ok(error instanceof AiSdkToolDeniedError);
    assert.equal(error.message, "Tool use denied");
    assert.equal(error.reason, undefined);
  });

  it("evaluates session-start once per callback set even when step zero is prepared again", async () => {
    const phases: string[] = [];
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "s",
      system: "base",
      evaluate(event) {
        phases.push(event.phase);
        return event.phase === "session-start" ? { decision: "allow", modelContext: "once" } : { decision: "observe" };
      },
    });
    // ai@7 prepares a step again when it retries the model call.
    assert.deepEqual(await callbacks.prepareStep({ stepNumber: 0 }), { system: "base\n\nonce" });
    assert.deepEqual(await callbacks.prepareStep({ stepNumber: 0 }), { system: "base\n\nonce" });
    assert.deepEqual(phases, ["session-start", "before-model", "before-model"]);
  });

  it("fails the step when the evaluator fails instead of allowing it", async () => {
    const callbacks = createAiSdkLoopCallbacks({
      adapter: createAiSdkAdapter(bridge),
      sessionId: "s",
      system: undefined,
      evaluate(event) {
        if (event.phase === "before-tool") throw new Error("policy unavailable");
        return { decision: "observe" };
      },
    });
    let executed = false;
    const tools = callbacks.wrapTools<{ tool: Required<Pick<FakeTool, "execute">> }>({ tool: { execute: () => { executed = true; return "ran"; } } });
    await assert.rejects(Promise.resolve(tools.tool.execute({}, { toolCallId: "c", messages: [] })), /policy unavailable/);
    assert.equal(executed, false);
  });
});
