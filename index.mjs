// Minimal reproduction: @mastra/langsmith exports a MODEL_INFERENCE span as a `chain` run when its end
// reaches the exporter after the end of the MODEL_GENERATION span around it.
// No LangSmith account or API key is needed: a local HTTP server stands in for LangSmith and records the runs.
//
// Usage:
//   node index.mjs                  default setup: the inference spans end after the generation span
//   node index.mjs generation-last  delays only MODEL_GENERATION events, so the exporter sees them last
import { createServer } from 'node:http';

import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import { createTool } from '@mastra/core/tools';
import { LangSmithExporter } from '@mastra/langsmith';
import { Observability } from '@mastra/observability';
import { Client } from 'langsmith';
import { z } from 'zod';

const scenario = process.argv[2] ?? 'default';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 1. Local stand-in for the LangSmith API that records created and patched runs.
const runs = new Map();
const record = run => runs.set(run.id, { ...(runs.get(run.id) ?? {}), ...run });
const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
        const data = body ? JSON.parse(body) : {};
        if (req.method === 'POST' && req.url === '/runs') record(data);
        if (req.method === 'PATCH' && req.url.startsWith('/runs/')) record({ id: req.url.split('/')[2], ...data });
        if (req.method === 'POST' && req.url === '/runs/batch') [...(data.post ?? []), ...(data.patch ?? [])].forEach(record);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
    });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const apiUrl = `http://127.0.0.1:${server.address().port}`;
const client = new Client({ apiUrl, apiKey: 'not-used', autoBatchTracing: false });

// 2. Fake model: a turn with a tool result gets the answer; otherwise the model calls the tool.
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const model = {
    specificationVersion: 'v2',
    provider: 'fake',
    modelId: 'fake-model',
    supportedUrls: {},
    doGenerate: async () => {
        throw new Error('not used');
    },
    doStream: async ({ prompt }) => {
        const parts = prompt.some(m => m.role === 'tool')
            ? [
                  { type: 'text-start', id: 'text' },
                  { type: 'text-delta', id: 'text', delta: 'It is sunny in Paris, with a high of 24°C.' },
                  { type: 'text-end', id: 'text' },
                  { type: 'finish', finishReason: 'stop', usage },
              ]
            : [
                  { type: 'tool-call', toolCallId: 'call-1', toolName: 'getWeather', input: JSON.stringify({ city: 'Paris' }) },
                  { type: 'finish', finishReason: 'tool-calls', usage },
              ];
        return {
            stream: new ReadableStream({
                start(controller) {
                    for (const part of [{ type: 'stream-start', warnings: [] }, { type: 'response-metadata', id: 'response', modelId: 'fake-model', timestamp: new Date() }, ...parts])
                        controller.enqueue(part);
                    controller.close();
                },
            }),
        };
    },
};

const getWeather = createTool({
    id: 'getWeather',
    description: 'Get the weather for a city',
    inputSchema: z.object({ city: z.string() }),
    execute: async () => ({ city: 'Paris', condition: 'sunny', highC: 24 }),
    toModelOutput: output => ({ type: 'json', value: output }),
});
const agent = new Agent({ id: 'weather-agent', name: 'Weather Agent', instructions: 'Answer weather questions using the tools.', model, tools: { getWeather } });

// 3. "generation-last" only changes the order in which the exporter sees span events: an async
// customSpanFormatter delays MODEL_GENERATION events so they reach the exporter after the inference events.
const customSpanFormatter =
    scenario === 'generation-last'
        ? async span => {
              if (span.type === SpanType.MODEL_GENERATION) await sleep(300);
              return span;
          }
        : undefined;
const exporter = new LangSmithExporter({ client, apiKey: 'not-used', apiUrl, projectName: 'repro', customSpanFormatter });
const mastra = new Mastra({
    agents: { agent },
    logger: false,
    observability: new Observability({ configs: { default: { serviceName: 'repro', exporters: [exporter] } } }),
});

// 4. One agent turn: a tool call, then the answer.
const result = await mastra.getAgent('agent').stream('What is the weather in Paris?');
for await (const _ of result.fullStream) {
    // drain the stream
}
await sleep(2000);
await exporter.flush?.();
await sleep(500);
server.close();

// 5. Report what LangSmith received.
const all = [...runs.values()].sort((a, b) => (a.dotted_order ?? '').localeCompare(b.dotted_order ?? ''));
const modelRuns = all.filter(run => /^llm:|inference/.test(run.name));
const time = value => (value ? new Date(value).toISOString().slice(17, 23) : '-');
console.log(`Scenario: ${scenario}\n`);
console.log('Model runs (end time = span end time sent by the exporter):');
for (const run of modelRuns) {
    const tokens = run.extra?.metadata?.usage_metadata?.total_tokens ?? 0;
    console.log(`  ${String(run.run_type).padEnd(5)} ${String(run.name).padEnd(22)} end=${time(run.end_time)} tokens=${tokens}`);
}
const llmRuns = all.filter(run => run.run_type === 'llm');
const toolResultInTrajectory = llmRuns.some(run => JSON.stringify(run.inputs?.messages ?? []).includes('sunny'));
const answerInTrajectory = llmRuns.some(run => run.name.startsWith('inference') && JSON.stringify(run.outputs ?? {}).includes('It is sunny'));
console.log(`\nTrajectory (built from llm runs): tool result included=${toolResultInTrajectory}, answer from the final model call included=${answerInTrajectory}`);
process.exit(0);
