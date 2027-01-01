import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureSpecPath, startFixtureApi } from '@bugpatrol/api-fixture';
import { buildContract, loadSpec, requestPolicy } from '@bugpatrol/contract';
import { type BugpatrolConfig, parseConfig } from '@bugpatrol/core';
import { ApiDriver, Pacer } from '@bugpatrol/drivers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';
import { serveTools } from './mcp-server.js';
import { type CaptureTarget, captureTargets } from './roles/capture.js';
import { ModelRuntime } from './runtime/model.js';
import { AgentSession } from './session.js';
import type { Runtime } from './types.js';
import { Vars } from './vars.js';

async function startRealApiDriver(vars: Vars) {
  const fixture = await startFixtureApi();
  const driver = new ApiDriver({
    url: fixture.url,
    credentials: { self: { Authorization: 'Bearer fixture-token-a', 'X-Workspace-Id': 'ws-a' } },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url: fixture.url,
      methods: ['GET', 'POST'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 2000,
    redact: (value) => vars.redact(value) as string,
  });
  await driver.connect();
  return {
    fixture,
    driver,
    async close() {
      await driver.close();
      await fixture.close();
    },
  };
}

function makeTargets(n: number): CaptureTarget[] {
  return Array.from({ length: n }, (_, index) => ({
    capture: { screenId: `api-screen-${index + 1}` },
    steps: [{ kind: 'request', method: 'GET', url: '/items' }],
  }));
}

function makeConfig(root: string, url: string): BugpatrolConfig {
  return parseConfig({
    version: 1,
    app: { platform: 'api', source: root, connect: { url } },
    agents: { fixer: { retest: { maxSteps: 2 } } },
  });
}

describe('multi-target API retest step budget exhaustion (#284)', () => {
  it('allows bounded finish_retest over MCP once step budget expires while blocking further actions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-retest-budget-mcp-'));
    const vars = new Vars();
    const api = await startRealApiDriver(vars);
    try {
      const config = makeConfig(root, api.fixture.url);
      const session = new AgentSession(root, config, vars, 'ses_budget_mcp', 'explorer', api.driver);
      const targets = makeTargets(4);
      let sawCaptureRefusal = '';
      let finishResultText = '';
      let finishIsError = true;

      const runtime: Runtime = {
        label: 'cli:fake-mcp',
        async run(task) {
          const mcp = await serveTools(task.tools, { maxCalls: task.maxSteps });
          const client = new Client({ name: 'test', version: '1.0.0' });
          const transport = new StreamableHTTPClientTransport(new URL(mcp.url));
          try {
            await client.connect(transport);
            // Step 1: make a real request so observe() has an HTTP exchange, then capture target 1.
            const firstReq = await client.callTool({
              name: 'request',
              arguments: { method: 'GET', url: '/items' },
            });
            expect(firstReq.isError).toBe(false);
            const firstCapture = await client.callTool({
              name: 'capture_after',
              arguments: { target: 1, reached: true, note: 'Target 1 captured cleanly.' },
            });
            expect(firstCapture.isError).toBe(false);
            for (let i = 2; i < task.maxSteps; i++) {
              const step = await client.callTool({
                name: 'request',
                arguments: { method: 'GET', url: '/items' },
              });
              expect(step.isError).toBe(false);
            }
            // Step budget is now exhausted: capture_after must be refused.
            const refused = await client.callTool({
              name: 'capture_after',
              arguments: { target: 2, reached: true, note: 'Should be refused' },
            });
            expect(refused.isError).toBe(true);
            sawCaptureRefusal = (refused.content as Array<{ text: string }>)[0]?.text ?? '';

            // Calling finish_retest once must succeed immediately with the saved evidence instead of deadlocking.
            const finished = await client.callTool({
              name: 'finish_retest',
              arguments: { summary: 'Captured target 1 before step budget ran out.' },
            });
            finishIsError = Boolean(finished.isError);
            finishResultText = (finished.content as Array<{ text: string }>)[0]?.text ?? '';
            return { stop: 'done', steps: task.maxSteps, costUsd: 0, summary: finishResultText, finished: true };
          } finally {
            await client.close();
            await mcp.close();
          }
        },
      };

      const outcome = await captureTargets(session, runtime, targets, {
        system: '',
        prompt: '',
        replay: { save: false },
      });

      expect(outcome.finished).toBe(true);
      expect(sawCaptureRefusal).toContain('The step budget is used.');
      expect(sawCaptureRefusal).toContain('finish_retest');
      expect(finishIsError).toBe(false);
      expect(finishResultText).toContain('Captured target 1 before step budget ran out.');
      expect(finishResultText).toContain('2, 3, 4');

      expect(targets[0]!.capture.reached).toBe(true);
      expect(targets[0]!.capture.after).toBeTruthy();
      expect(targets[0]!.capture.note).toBe('Target 1 captured cleanly.');

      for (const index of [1, 2, 3]) {
        expect(targets[index]!.capture.reached).toBe(false);
        expect(targets[index]!.capture.after).toBeUndefined();
        expect(targets[index]!.capture.note).toContain('Untested');
        expect(targets[index]!.capture.note).toContain('48 steps');
        expect(targets[index]!.capture.note).toContain(`target ${index + 1}`);
      }
    } finally {
      await api.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('allows ModelRuntime single hand-back turn to complete finish_retest with explicit untested target reasons', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-retest-budget-model-'));
    const vars = new Vars();
    const api = await startRealApiDriver(vars);
    const previousKey = process.env.BUGPATROL_MODEL_API_KEY;
    process.env.BUGPATROL_MODEL_API_KEY = 'test-key';
    let callCount = 0;
    const targets = makeTargets(4);
    const maxSteps = 12 * targets.length;
    const server = createServer((_req, res) => {
      callCount++;
      let toolCall: { id: string; name: string; arguments: Record<string, unknown> };
      if (callCount === 1) {
        toolCall = {
          id: `call_${callCount}`,
          name: 'request',
          arguments: { method: 'GET', url: '/items' },
        };
      } else if (callCount === 2) {
        toolCall = {
          id: `call_${callCount}`,
          name: 'capture_after',
          arguments: { target: 1, reached: true, note: 'Target 1 verified.' },
        };
      } else if (callCount <= maxSteps) {
        toolCall = {
          id: `call_${callCount}`,
          name: 'request',
          arguments: { method: 'GET', url: '/items' },
        };
      } else {
        toolCall = {
          id: `call_${callCount}`,
          name: 'finish_retest',
          arguments: { summary: 'Captured target 1; budget ended before targets 2-4.' },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: toolCall.id,
                    type: 'function',
                    function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fake LLM server did not bind');
    try {
      const config = makeConfig(root, api.fixture.url);
      const session = new AgentSession(root, config, vars, 'ses_budget_model', 'explorer', api.driver);
      const runtime = new ModelRuntime({
        runtime: 'model',
        via: 'custom',
        endpoint: `http://127.0.0.1:${address.port}/v1/chat/completions`,
        model: 'gpt-test',
      });

      const outcome = await captureTargets(session, runtime, targets, {
        system: '',
        prompt: '',
        replay: { save: false },
      });

      expect(outcome.stop).toBe('max-steps');
      expect(outcome.finished).toBe(true);
      expect(outcome.steps).toBe(maxSteps);
      expect(targets[0]!.capture.reached).toBe(true);
      expect(targets[0]!.capture.note).toBe('Target 1 verified.');
      for (const index of [1, 2, 3]) {
        expect(targets[index]!.capture.reached).toBe(false);
        expect(targets[index]!.capture.after).toBeUndefined();
        expect(targets[index]!.capture.note).toContain('Untested');
        expect(targets[index]!.capture.note).toContain('48 steps');
      }
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      if (previousKey === undefined) delete process.env.BUGPATROL_MODEL_API_KEY;
      else process.env.BUGPATROL_MODEL_API_KEY = previousKey;
      await api.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('annotates target 1 with the step-budget reason when zero capture_after calls ran and fallback snapshot was saved', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-retest-budget-fallback-'));
    const vars = new Vars();
    const api = await startRealApiDriver(vars);
    try {
      const config = makeConfig(root, api.fixture.url);
      const session = new AgentSession(root, config, vars, 'ses_budget_fallback', 'explorer', api.driver);
      const targets = makeTargets(2);

      const runtime: Runtime = {
        label: 'cli:budget-fallback',
        async run(task) {
          const mcp = await serveTools(task.tools, { maxCalls: task.maxSteps });
          const client = new Client({ name: 'test', version: '1.0.0' });
          const transport = new StreamableHTTPClientTransport(new URL(mcp.url));
          try {
            await client.connect(transport);
            for (let index = 0; index < task.maxSteps; index++) {
              const step = await client.callTool({ name: 'request', arguments: { method: 'GET', url: '/items' } });
              expect(step.isError).toBe(false);
            }
            const finished = await client.callTool({
              name: 'finish_retest',
              arguments: { summary: 'Budget ended before any target was captured.' },
            });
            expect(finished.isError).toBe(false);
            return { stop: 'done', steps: task.maxSteps, costUsd: 0, finished: true };
          } finally {
            await client.close();
            await mcp.close();
          }
        },
      };

      const outcome = await captureTargets(session, runtime, targets, {
        system: '',
        prompt: '',
        replay: { save: false },
      });

      expect(outcome.finished).toBe(true);
      expect(targets[0]!.capture.after).toBeDefined();
      expect(targets.map(({ capture }) => capture.reached)).toEqual([false, false]);
      expect(targets.map(({ capture }) => capture.note)).toEqual([
        'Untested: step budget (24 steps) expired before target 1 was captured.',
        'Untested: step budget (24 steps) expired before target 2 was captured.',
      ]);
    } finally {
      await api.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
