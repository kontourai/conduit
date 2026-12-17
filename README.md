# Conduit

**Portable agent-host contracts: lifecycle projection, asset installation, and executable conformance evidence.**

[![npm version](https://img.shields.io/npm/v/%40kontourai%2Fconduit)](https://www.npmjs.com/package/@kontourai/conduit)
[![CI](https://github.com/kontourai/conduit/actions/workflows/ci.yml/badge.svg)](https://github.com/kontourai/conduit/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-kontourai.github.io-blue)](https://kontourai.github.io/conduit/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

[Documentation](https://kontourai.github.io/conduit/)

Conduit is the portable boundary between agent products and the places they run.
It describes lifecycle events, phase-specific context injection and decision
fidelity, and
installation of skills, agents, hooks, prompts, commands, and context assets.

Conduit does not define workflows, prompts, gates, evidence policy, model
routing, or application behavior. Products own those semantics; host adapters
only project them and report limitations through conformance evidence.

Two adapter shapes ship initially:

- `createManifestHarnessAdapter` for filesystem/config-driven harnesses. The
  caller owns every target mapping and write operation.
- `createInProcessHostAdapter` for SDKs and frameworks with programmatic
  lifecycle and asset-registration surfaces.

`probeHostConformance()` produces executable capability evidence. It never
installs its probe assets through the adapter under test, so probing an adapter
bound to a real host leaves that host unchanged. For an adapter created by a
Conduit factory, the probe runs the adapter's target mapping and fidelity rules
without calling its `write` or `installAsset` binding, so a binding that fails
to write still passes. Reports mark such entries `installEvidence: "inert"`
with the limitation `probe.install-io=not-exercised`. To exercise your own
install I/O, pass `{ installSandbox: root => createAdapter(bindingFor(root)) }`.
The probe creates a fresh, empty, private temporary root, installs through the
adapter your factory builds for it, checks each resolved target lies inside
the root before writing it, and removes the root. Those entries are marked
`installEvidence: "sandbox"`. [Getting started](docs/getting-started.md) lists
what the check cannot catch. Any other adapter is refused with
`UnsafeConformanceProbeError` before anything is installed. Installation
receipts contain asset identities, kinds, and SHA-256 digests, never asset
contents, host-resolved targets, or credentials.

`deriveConformanceLimitations()` converts every non-native capability fidelity
and failed executable probe into a stable, product-neutral limitation. Reports
merge those derived entries with optional host-authored explanatory prose,
deduplicate them, and use the same sorted list for JSON and Markdown evidence.
Native capabilities and passing probes do not produce limitations.

## Shipped host profiles

Conduit includes `createClaudeCodeAdapter`, `createCodexAdapter`, and
`createOpenCodeAdapter` for local harnesses, plus `createStrandsAdapter`,
`createVoltAgentAdapter`, and `createAiSdkAdapter` for in-process frameworks.
The optional `@kontourai/conduit/pi` entrypoint adds Pi 0.80.6+ extension lifecycle binding.
The optional `@kontourai/conduit/kiro` entrypoint maps Kiro CLI 2.13+ custom
agent hooks without making Kiro a package dependency.
The optional `@kontourai/conduit/ai-sdk` entrypoint turns an adapter and an
application evaluator into Vercel AI SDK 6 tool-loop callbacks without making
`ai` a package dependency.
Local adapters require
explicit `resolveTarget` and `write` bindings. Framework adapters require an
explicit `applyOutcome` bridge and optionally accept `installAsset`.

The factories do not discover home directories, mutate configuration, load
framework packages, or read credentials. Applications bind the public
extension seams and own framework object lifetimes and version compatibility.
This keeps one portable definition selectable across runtimes without claiming
that every runtime exposes the same controls.

```ts
const local = createCodexAdapter({
  resolveTarget: asset => configuredTargets[asset.kind]?.(asset.id),
  write: (target, content) => hostConfigWriter(target, content),
});
const embedded = createStrandsAdapter({
  installAsset: asset => registerWithApplication(asset),
  applyOutcome: (event, outcome) => strandsHookBridge(event, outcome),
});
```

Capability values distinguish `native`, `approximated`, `observational`,
`static-only`, and `unavailable`. The Codex profile claims `before-tool`
blocking and context injection through Codex hooks; every other Codex phase is
observational or unavailable. Strands, VoltAgent, and the AI SDK remain
caller-bound because Conduit does not depend on their runtime packages.

Every lifecycle phase has separate `decision` and `contextInjection` fidelity.
This prevents a host with native pre-tool denial, for example, from appearing
to support denial at session start or after a tool result. `native` and
`approximated` can affect execution; `observational`, `static-only`, and
`unavailable` are projected without dynamic influence. The deprecated
aggregate `blocking` and `contextInjection` fields remain accepted for source
compatibility. `normalizeCapabilities()` migrates them deterministically to
all phases when an older caller omits `influence`.

Reference rows are explicitly `adapter-contract` evidence: they prove the
projection and redaction contract, not a live host. A consumer records
`host-bound` evidence with its actual host identity, version, and real bindings
before using the matrix for runtime selection.

Pi consumers register the dependency-free handlers returned by
`createPiLifecycleHandlers()` with the public `session_start`,
`before_agent_start`, `tool_call`, `tool_result`, and `agent_settled` extension
events. The host supplies its stable session identity and application
evaluator. Tool denials preserve the evaluator's reason, and model context is
appended without rewriting its content. Installation remains caller-bound
through `createPiAdapter()`.

```ts
import {
  createPiAdapter,
  createPiLifecycleHandlers,
} from "@kontourai/conduit/pi";

export default function conduitExtension(pi) {
  const handlers = createPiLifecycleHandlers({
    adapter: createPiAdapter({
      resolveTarget: asset => configuredTargets[asset.kind]?.(asset.id),
      write: (target, content) => hostConfigWriter(target, content),
    }),
    sessionId: (_phase, _event, context) => context.sessionManager.getSessionId(),
    evaluate: event => applicationPolicy.evaluate(event),
  });
  pi.on("session_start", handlers.sessionStart);
  pi.on("before_agent_start", handlers.beforeAgentStart);
  pi.on("tool_call", handlers.toolCall);
  pi.on("tool_result", handlers.toolResult);
  pi.on("agent_settled", handlers.agentSettled);
}
```

Kiro CLI consumers decode the hook event received on stdin, evaluate it through
`evaluateKiroHook()`, and write the returned streams and exit code unchanged.
The bridge maps `agentSpawn`, `userPromptSubmit`, `preToolUse`, `postToolUse`,
and `stop` to Conduit's lifecycle. The application remains responsible for
policy evaluation and for registering its executable bridge in a Kiro custom
agent configuration.

```ts
import {
  createKiroAdapter,
  evaluateKiroHook,
} from "@kontourai/conduit/kiro";

const result = await evaluateKiroHook({
  adapter: createKiroAdapter({
    resolveTarget: asset => configuredTargets[asset.kind]?.(asset.id),
    write: (target, content) => hostConfigWriter(target, content),
  }),
  evaluate: event => applicationPolicy.evaluate(event),
}, JSON.parse(await readStdin()));

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
```

Kiro CLI context files are startup resources, command assets have no native
resource kind, and blocking is enforceable by the documented hook protocol at
pre-tool and stop. The generated evidence records these limitations rather than
generalizing from Kiro IDE hooks or another host.

AI SDK consumers pass the callbacks returned by `createAiSdkLoopCallbacks()`
to one `generateText`, `streamText`, or `ToolLoopAgent` run. `prepareStep`
evaluates session start on its first call and the model step on every call,
and returns the step's `system` with any projected context. `wrapTools()`
evaluates each tool call before its `execute` and refuses a denied call with
the evaluator's reason. `onStepFinish` and `onFinish` report tool results and
completion. The AI SDK has no session or hook registry, so session start,
before-tool, and after-tool are recorded as `approximated`.

```ts
import { stepCountIs, generateText } from "ai";
import {
  createAiSdkAdapter,
  createAiSdkLoopCallbacks,
} from "@kontourai/conduit/ai-sdk";

const conduit = createAiSdkLoopCallbacks({
  adapter: createAiSdkAdapter({ applyOutcome: (_event, outcome) => outcome }),
  sessionId,
  system,
  evaluate: event => applicationPolicy.evaluate(event),
});
const result = await generateText({
  model,
  system,
  prompt,
  tools: conduit.wrapTools(tools),
  stopWhen: stepCountIs(10),
  prepareStep: conduit.prepareStep,
  onStepFinish: conduit.onStepFinish,
  onFinish: conduit.onFinish,
});
```

## Executable support evidence

`npm run conformance:generate` executes common probes and writes stable,
timestamp-free JSON in `conformance/host-conformance.json` plus the generated
matrix in `docs/host-conformance.md`. `npm run conformance:check` fails when
either artifact is stale and runs inside `npm run verify` and CI.
The published `schemas/host-conformance.schema.json` defines the versioned
machine-readable result contract. Schema version 3 records phase influence
and how the probe installed its assets. `parseConformanceReport()` also reads
version 2 and rejects other versions with
`UnsupportedConformanceSchemaVersionError` instead of silently reinterpreting
evidence.

The committed reference rows record host id and version `unbound` with
`adapter-contract` evidence rather than making an unverified package-version
claim; their limitations name what the caller must bind. Consumers can
generate evidence with the exact host version they bind.
