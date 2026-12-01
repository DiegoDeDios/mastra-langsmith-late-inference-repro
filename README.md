# Mastra LangSmith: late model calls are exported as chain runs

Minimal reproduction for `@mastra/langsmith` 1.5.0-alpha.1, the release that exports each model call (`MODEL_INFERENCE`) as its own LangSmith `llm` run ([mastra-ai/mastra#31476](https://github.com/mastra-ai/mastra/pull/31476), for [#31316](https://github.com/mastra-ai/mastra/issues/31316)).

That only works when every `MODEL_INFERENCE` span's end reaches the exporter before the end of the `MODEL_GENERATION` span around it. When a model call ends later, the exporter exports it as a `chain` run with no usage, and the generation run stays `llm` with all the tokens. LangSmith builds a thread's trajectory from `llm` runs, so the trajectory loses that model call: its input (with the tool results) and its output (the answer).

## Run it

```bash
npm install
npm start                           # default setup
node index.mjs generation-last      # same turn, generation events reach the exporter last
```

No LangSmith account or API key is needed. The script points a `langsmith` `Client` at a local HTTP server that records the runs the exporter sends, and uses a fake `LanguageModelV2` that calls one tool and then answers.

## Output

Default setup. Both model calls end a few milliseconds after the generation span:

```text
Model runs (end time = span end time sent by the exporter):
  llm   llm: 'fake-model'      end=01.612 tokens=30
  chain inference: 0           end=01.617 tokens=0
  chain inference: 1           end=01.618 tokens=0
Trajectory (built from llm runs): tool result included=false, answer from the final model call included=false
```

`generation-last`, where an async `customSpanFormatter` delays only `MODEL_GENERATION` events:

```text
Model runs (end time = span end time sent by the exporter):
  chain llm: 'fake-model'      end=04.926 tokens=0
  llm   inference: 0           end=04.869 tokens=15
  llm   inference: 1           end=04.876 tokens=15
Trajectory (built from llm runs): tool result included=true, answer from the final model call included=true
```

## Cause

In `LangSmithExporter.countedUsage`, a `MODEL_INFERENCE` span returns no usage once the generation's conversation has ended:

```js
if (span.type === SpanType.MODEL_INFERENCE) {
    if (span.endTime && span.metadata?.resumed && !attributes?.completionStartTime) return void 0;
    if (conversation?.ended) return void 0;
    // ...
}
if (!conversation || !span.endTime) return usage;
conversation.ended = true;
```

`buildRunTreePayload` then sets `run_type` to `usage ? "llm" : "chain"`. The order of span ends is not guaranteed: here the fake model streams instantly and `@mastra/core` ends both `inference: N` spans after the generation span; with a real provider behind a streaming proxy, the final `inference: N` span can end after its generation span; and an async `customSpanFormatter` (for example PII redaction through an external service) changes the order in which the exporter receives the events.

## Versions

- `@mastra/core` 1.87.0-alpha.4
- `@mastra/langsmith` 1.5.0-alpha.1 (latest)
- `@mastra/observability` 1.24.4-alpha.1
- `langsmith` 0.11.8
- Node.js 26.13.1
