# Maintaining Auto Mode Proxy

[简体中文](architecture.zh-CN.md) · [Configuration](config.md) · [Threat model](threat-model.md) · [Evaluation](../eval/README.md)

## Follow one tool call

1. [The runtime](../src/server/runtime.ts) starts the gateway and, when enabled in enforce mode, a separate approval listener. Both use the same in-process broker. Shutdown settles pending approvals before draining the gateway and audit queue.
2. [The app](../src/server/app.ts) authenticates the request, matches a route and reads the body under its byte limit. [The request planner](../src/server/plan.ts) selects a passthrough, generation, trusted classifier or rejection. Metadata comes from a parsed view. Preserve the original request bytes except for explicit safeguards removal or trusted classifier preparation.
3. [The transfer](../src/server/upstream.ts) owns connection and read deadlines. It primes one chunk so an initial timeout can still return HTTP 504. [The generation handler](../src/server/generation.ts) checks redirects and media types and selects an adapter. [The transport boundary](../src/server/transport.ts) replaces deferred body failures with safe errors before they reach the Node server.
4. An adapter recognizes a complete [ToolCall](../src/domain/request.ts). The generation handler passes the full request metadata to [normalization](../src/gate/normalize/index.ts) for capability detection. It gives the gate a smaller context. Only the redacted [decision state](../src/policy/state-builder.ts) goes to model providers.
5. [The gate](../src/gate/decide.ts) returns a [Verdict](../src/domain/verdict.ts) and queues an audit entry. The adapter owns the client-visible representation of that verdict and the point at which execution may be released.

The [dependency tests](../test/architecture/dependencies.test.ts) check both files and top-level directories, including type imports and re-exports. Domain contracts have no internal dependencies outside `domain/`. Policy owns its [override schema](../src/policy/overrides.ts) and [resolved policy](../src/policy/effective.ts). Configuration composes the schemas. The server connects gate and protocols through callbacks. Shared protocol modules and individual adapters stay independent of sibling adapters.

## What changes where

| Change | Start here | Preserve |
| --- | --- | --- |
| New tool name or input shape | [gate/normalize](../src/gate/normalize/index.ts) | Original wire name, namespace, raw audit input, paths and every visible capability |
| Local rule or threshold | [gate/rules.ts](../src/gate/rules.ts) and [policy/constants.ts](../src/policy/constants.ts) | Rule precedence, fail-closed structural checks and shared evaluation behavior |
| First-stage provider | [decision/scoring.ts](../src/decision/scoring.ts), [factory](../src/decision/chain.ts) and [configuration](../src/config/schema.ts) | Ordered fallback, complete probability validation, bounded retries and unknown usage |
| Gray-area review | [gate/review.ts](../src/gate/review.ts) and [gate/human.ts](../src/gate/human.ts) | Distinguish invalid responses, unavailable reviewers and human escalation |
| Protocol behavior | The adapter's `stream.ts`, `nonstream.ts`, tool or item tracker and output code | Validate identity and completeness before releasing execution |
| New protocol | [Request protocols](../src/domain/request.ts), [request context](../src/protocols/request-context.ts), [router](../src/server/router.ts), [adapter registry](../src/server/generation.ts) and normalization | Exercise both JSON and SSE, including mixed turns, cancellations and shadow delivery |
| Approval UI | [Static page](../src/approval/page.html), [authenticated API](../src/approval/web.ts) and [broker](../src/approval/broker.ts) | Only the generated CSP nonce enters the template. Render untrusted subjects as text. The [build](../tsup.config.ts) ships the template beside the CLI |
| Configuration | [Zod schema](../src/config/schema.ts), [init](../src/cli/init.ts) and [reference](config.md) | Defaults, generated examples, validation and redaction must agree |
| Assessment or report format | [Execution plan](../src/eval/plan.ts), [runner](../src/eval/runner.ts), [coverage](../src/eval/coverage.ts), [metrics](../src/eval/metrics.ts) and [fingerprints](../src/eval/fingerprints.ts) | Validate all transforms before provider work, recompute report evidence and include moved engine code in source fingerprints |

## Protocol lifetimes

[StreamSession](../src/protocols/stream-session.ts) handles pull demand, idle and completion deadlines, keepalives, cancellation and ownership. Each adapter implements `StreamTurn`. Its synchronous `accept` handles one complete frame. Its asynchronous `finish` validates the end of the turn and releases held output. Keep frame validation in the same continuation as the read so a queued model call cannot outrun an already buffered rejection.

| Protocol | Immediate output | When decisions start | Held output |
| --- | --- | --- | --- |
| Anthropic Messages | Early content, ping and error | After EOF, terminal checks and tool ID validation | Ordered suffix from the first tool, with in-place replacements or native safeguards |
| OpenAI Responses | Early content and control-only events | Serially as execution items complete | Ordered suffix through the validated terminal snapshot and EOF. Rewrite blocked items in both events and terminal output |
| OpenAI Chat Completions | Safe content and reasoning, including the safe part of a mixed chunk | At a valid finish reason | Execution, finish, authoritative usage and `[DONE]` through EOF |

- The [SSE parser](../src/protocols/sse.ts) separates original bytes from temporary strings. Aggregate chunk classification reserves space. Only a frame's own classification can validate its payload. Copy any headers needed for later rewriting before releasing semantic storage.
- [JSON collection](../src/protocols/collect-json.ts) incrementally accounts pending reasoning before consolidation, decoding and parsing. [JsonBody](../src/protocols/json-body.ts) owns the original and the temporary representations until transfer. Unchanged payloads retain the original bytes.
- The [response budget](../src/protocols/response-budget.ts) tracks the aggregate and the reasoning subset together. Reserve before allocating. Drop references before returning credit. A borrowed ledger can contain unrelated live work. [Shadow observation](../src/protocols/shadow.ts) has its own bounded queue and preserves client bytes.

## Decision lifetimes

[DecisionRun](../src/gate/run.ts) owns one model deadline and the stages of one decision. [Review](../src/gate/review.ts) distinguishes cacheable verdicts, invalid review responses and human escalation. Clear the model timer before a human wait and preserve caller cancellation. Never cache escalations. [Cache](../src/gate/cache.ts) hits carry no historical charges. A stage with unknown usage makes the corresponding total unknown.

| Decision path | Result | Cache |
| --- | --- | --- |
| Local rule resolves the action | Rule outcome | No |
| Scores meet an allow or block threshold | Threshold outcome | Yes |
| Gray scores with no reviewer and no human broker | Block | Yes |
| Valid reviewer allow or block | Reviewer outcome | Yes |
| Invalid review, or uncertainty without a human broker | Block | No |
| Unavailable model or model timeout | Use `gate.on_provider_failure`. Caller cancellation always blocks | No |
| Gray scores without a reviewer, or valid reviewer uncertainty, with human approval enabled | Wait for a human. Timeout, cancellation and queue rejection block | No |

Shadow records hypothetical decisions, preserves original bytes and skips human escalation. See the [gate tests](../test/gate/decide.test.ts), [human approval tests](../test/gate/human-approval.test.ts) and [whole-turn timeout tests](../test/protocols/decision-timeout.test.ts).

Use the same [redaction rules](../src/policy/redact.ts) across provider state, approval subjects, logs and [audit](../src/audit/record.ts). Redact complete credential values before truncating. Keep raw action data out of provider payloads. Runtime statistics are snapshots scoped to one gate.

## Local verification

Use the [supported Node and npm versions](../package.json). The routine below uses fixtures and offline evaluation.

```sh
npm run typecheck
npm run lint
npm test -- --maxWorkers=1 --coverage
npm run build
npm run docs:check
npm run test:performance
npm run eval -- --rules-only
```

The [lifecycle suite](../test/protocols/lifecycle.test.ts) exercises cancellation and resource ownership across all three adapters. The [incremental parser tests](../test/protocols/json-retention.test.ts) exercise multibyte characters, duplicate keys and chunk boundaries. The [integration matrix](../test/integration/matrix.test.ts) exercises the gateway with local upstreams.

For targeted changes, pass paths to Vitest, for example `npm test -- --maxWorkers=1 test/architecture test/protocols test/integration`. Keep the coverage rules for extracted stream helpers when moving code. Test packaged assets from outside the checkout. The rules-only safety gate, numerical accuracy and live provider acceptance are separate results. See [verification](verification.md) for the evidence boundaries.
