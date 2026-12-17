import type {
  AgentHostAdapter,
  LifecycleEvent,
  LifecycleOutcome,
  LifecyclePhase,
} from "./index.js";

export { aiSdkCapabilities, createAiSdkAdapter } from "./index.js";

/*
 * Structural views of the Vercel AI SDK loop surfaces this binding uses. They
 * declare only the fields Conduit reads, so values from `ai@6` (and `ai@7`)
 * satisfy them without Conduit importing or pinning the `ai` package.
 */

/** The argument the AI SDK passes to `prepareStep`. */
export interface AiSdkPrepareStepOptions {
  stepNumber: number;
}

/**
 * The `prepareStep` result this binding returns: a `system` override for the
 * step. An empty array means "no system message" in both `ai@6` and `ai@7`.
 */
export interface AiSdkPrepareStepResult {
  system: string | [];
}

/** The options the AI SDK passes to a tool's `execute`. */
export interface AiSdkToolExecutionOptions {
  toolCallId: string;
}

/** A content part of a finished step. Only tool outcomes are read. */
export interface AiSdkStepContentPart {
  type: string;
  toolCallId?: string;
  toolName?: string;
  error?: unknown;
}

/** The step result the AI SDK passes to `onStepFinish`. */
export interface AiSdkStepResult {
  content: readonly AiSdkStepContentPart[];
}

/** The event a before-tool evaluation receives as `context.hostEvent`. */
export interface AiSdkToolCallEvent {
  toolName: string;
  toolCallId: string;
  input: unknown;
  options: AiSdkToolExecutionOptions;
}

export interface AiSdkLoopBindingOptions {
  adapter: AgentHostAdapter;
  /** The host-owned session identity for this loop run. */
  sessionId: string;
  /**
   * The base system prompt passed to the same `generateText`, `streamText`, or
   * `ToolLoopAgent` call, or `undefined` when the call has none. It is
   * required because the returned `prepareStep` sets the step's `system` and
   * must not discard the application's own prompt.
   */
  system: string | undefined;
  evaluate(event: LifecycleEvent): LifecycleOutcome | Promise<LifecycleOutcome>;
}

export interface AiSdkLoopCallbacks {
  /** Pass as `prepareStep`. Evaluates session-start once, then before-model each step. */
  prepareStep(options: AiSdkPrepareStepOptions): Promise<AiSdkPrepareStepResult>;
  /** Wrap the `tools` record so each `execute` evaluates before-tool first. */
  wrapTools<TOOLS extends Readonly<Record<string, object>>>(tools: TOOLS): TOOLS;
  /** Pass as `onStepFinish` (`onStepEnd` in `ai@7`). Evaluates after-tool per tool outcome. */
  onStepFinish(step: AiSdkStepResult): Promise<void>;
  /** Pass as `onFinish` (`onEnd` in `ai@7`). Evaluates stop once the loop completes. */
  onFinish(event: unknown): Promise<void>;
}

/**
 * Raised from a wrapped tool's `execute` when the projected before-tool
 * decision is `deny`. The AI SDK records it as a `tool-error` and shows its
 * message, the deny reason, to the model; the original `execute` never runs.
 */
export class AiSdkToolDeniedError extends Error {
  readonly code = "AI_SDK_TOOL_DENIED";
  constructor(
    readonly toolName: string,
    readonly toolCallId: string,
    readonly reason: string | undefined,
  ) {
    super(reason ?? "Tool use denied");
    this.name = "AiSdkToolDeniedError";
  }
}

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  value != null && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function";

const isAsyncGeneratorFunction = (value: unknown): boolean =>
  Object.prototype.toString.call(value) === "[object AsyncGeneratorFunction]";

const joinContext = (parts: readonly (string | undefined)[]): string | [] => {
  const present = parts.filter((part): part is string => Boolean(part));
  return present.length > 0 ? present.join("\n\n") : [];
};

/**
 * Create AI SDK tool-loop callbacks for one loop run.
 *
 * Pass `prepareStep`, `wrapTools(tools)`, `onStepFinish`, and `onFinish` to a
 * single `generateText`, `streamText`, or `ToolLoopAgent` run, and create a
 * new set for each run: session-start fires on the first `prepareStep` call,
 * and its context is kept for the rest of that run.
 *
 * Each step's `system` is rebuilt from `options.system`, the session-start
 * context, and the step's before-model context, so context never accumulates
 * across steps even where the SDK carries a `system` override forward.
 */
export function createAiSdkLoopCallbacks(
  options: AiSdkLoopBindingOptions,
): AiSdkLoopCallbacks {
  const evaluate = async (
    phase: LifecyclePhase,
    hostEvent: unknown,
  ): Promise<LifecycleOutcome> => {
    const event: LifecycleEvent = {
      phase,
      sessionId: options.sessionId,
      context: Object.freeze({ hostEvent }),
    };
    return await options.adapter.project(event, await options.evaluate(event));
  };

  let started = false;
  let sessionContext: string | undefined;

  const guard = async (
    toolName: string,
    input: unknown,
    executionOptions: AiSdkToolExecutionOptions,
  ): Promise<void> => {
    const hostEvent: AiSdkToolCallEvent = {
      toolName,
      toolCallId: executionOptions.toolCallId,
      input,
      options: executionOptions,
    };
    const outcome = await evaluate("before-tool", hostEvent);
    if (outcome.decision === "deny") {
      throw new AiSdkToolDeniedError(toolName, executionOptions.toolCallId, outcome.reason);
    }
  };

  const wrapExecute = (
    toolName: string,
    tool: object,
    execute: (input: unknown, options: AiSdkToolExecutionOptions) => unknown,
  ) => {
    if (isAsyncGeneratorFunction(execute)) {
      // Keep streaming tools streaming: the SDK reports each yielded value as a
      // preliminary result and the last one as the final result.
      return async function* (input: unknown, executionOptions: AiSdkToolExecutionOptions) {
        await guard(toolName, input, executionOptions);
        yield* execute.call(tool, input, executionOptions) as AsyncIterable<unknown>;
      };
    }
    return async (input: unknown, executionOptions: AiSdkToolExecutionOptions) => {
      await guard(toolName, input, executionOptions);
      const result = await execute.call(tool, input, executionOptions);
      if (!isAsyncIterable(result)) return result;
      // A non-generator `execute` that returns an async iterable resolves to its
      // last value, the value the SDK would record as the final tool result.
      let last: unknown;
      for await (const value of result) last = value;
      return last;
    };
  };

  const callbacks: AiSdkLoopCallbacks = {
    async prepareStep(step) {
      if (!started) {
        started = true;
        sessionContext = (await evaluate("session-start", step)).modelContext;
      }
      const outcome = await evaluate("before-model", step);
      return { system: joinContext([options.system, sessionContext, outcome.modelContext]) };
    },
    wrapTools(tools) {
      const wrapped: Record<string, object> = {};
      for (const [toolName, tool] of Object.entries(tools)) {
        const execute = (tool as { execute?: unknown }).execute;
        wrapped[toolName] = typeof execute === "function"
          ? { ...tool, execute: wrapExecute(toolName, tool, execute as (input: unknown, options: AiSdkToolExecutionOptions) => unknown) }
          : tool;
      }
      return wrapped as typeof tools;
    },
    async onStepFinish(step) {
      for (const part of step.content) {
        if (part.type !== "tool-result" && part.type !== "tool-error") continue;
        // A denied call never ran, so it has no after-tool event.
        if (part.type === "tool-error" && part.error instanceof AiSdkToolDeniedError) continue;
        await evaluate("after-tool", part);
      }
    },
    async onFinish(event) {
      await evaluate("stop", event);
    },
  };
  return Object.freeze(callbacks);
}
