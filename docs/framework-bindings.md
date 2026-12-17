# Framework lifecycle bindings

Conduit does not import or pin an agent framework. An application translates
the framework's public hook or event objects at its composition root and
supplies that translation as a `LifecycleRegistrar`.

```ts
const adapter = createVoltAgentAdapter({
  installAsset: applicationAssetRegistry.install,
  applyOutcome: voltAgentOutcomeBridge,
});

const dispose = bindAdapterLifecycle({
  adapter,
  registrar: {
    register(phase, handler) {
      return applicationVoltAgentHooks.on(phase, frameworkEvent =>
        handler(toConduitEvent(phase, frameworkEvent)),
      );
    },
  },
  evaluate: event => applicationLifecyclePolicy.evaluate(event),
});
```

The same composition works with `createStrandsAdapter`; only the registrar and
outcome translator change. `evaluate` stays application-owned, so workflow,
approval, evidence, and model-routing policy never enters Conduit.

## Vercel AI SDK

The AI SDK has no hook registry for a `LifecycleRegistrar` to target. Its tool
loop is configured per call, so `@kontourai/conduit/ai-sdk` returns the loop
callbacks directly. Pass them to one `generateText`, `streamText`, or
`ToolLoopAgent` run:

```ts
import { stepCountIs, streamText } from "ai";
import {
  createAiSdkAdapter,
  createAiSdkLoopCallbacks,
} from "@kontourai/conduit/ai-sdk";

const system = applicationSystemPrompt;
const conduit = createAiSdkLoopCallbacks({
  adapter: createAiSdkAdapter({
    installAsset: applicationAssetRegistry.install,
    applyOutcome: (_event, outcome) => outcome,
  }),
  sessionId: applicationSessionId,
  system,
  evaluate: event => applicationLifecyclePolicy.evaluate(event),
});

const result = streamText({
  model,
  system,
  messages,
  tools: conduit.wrapTools(applicationTools),
  stopWhen: stepCountIs(20),
  prepareStep: conduit.prepareStep,
  onStepFinish: conduit.onStepFinish,
  onFinish: conduit.onFinish,
});
```

Pass the same `system` to the binding and the call: `prepareStep` returns each
step's full `system`, made of that prompt plus any projected context. Create a
new set of callbacks for each run. In `ai` 7, pass `onStepFinish` as
`onStepEnd` and `onFinish` as `onEnd`; the deprecated names still work.

The binding does not set `stopWhen`, so keep your own step limit. It does not
use `needsApproval`: a projected `deny` is a refusal, raised from the wrapped
`execute` as `AiSdkToolDeniedError` with the reason the model sees. Approval
flows, if any, remain application code. The [Reference](reference.md#ai-sdk-entrypoint)
lists each callback and the cases the wrapper cannot intercept.

## Evidence

The committed matrix records the Strands, VoltAgent, and AI SDK references as
`adapter-contract` evidence with host id and version `unbound` and the
limitation that framework objects and hook registration are supplied by the
caller. It proves Conduit's side of the contract but does not claim a
particular framework package version. A consumer should generate evidence with
its actual framework version after registering real hooks.
