import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureSpecPath, startFixtureApi } from '@bugpatrol/api-fixture';
import { buildContract, loadSpec, requestPolicy } from '@bugpatrol/contract';
import { parseConfig, type RoutineStep } from '@bugpatrol/core';
import { ApiDriver, Pacer } from '@bugpatrol/drivers';
import { expect, it } from 'vitest';
import { replaySteps, resolveShiftedPointer, resolveShiftedPointers, widenPaginationLimit } from './replay.js';
import { type CaptureTarget, captureTargets } from './roles/capture.js';
import { AgentSession } from './session.js';
import { Vars } from './vars.js';
import { Workspace } from './workspace.js';

it('replays fresh string and numeric ids without rewriting literal request data', async () => {
  const fixture = await startFixtureApi();
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-api-replay-'));
  const vars = new Vars();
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
    timeoutMs: 1000,
    redact: (value) => vars.redact(value) as string,
  });
  try {
    await driver.connect();
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url: fixture.url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    // The literal name holds the digits of the ids that the replays capture.
    const steps: RoutineStep[] = [
      {
        kind: 'request',
        method: 'POST',
        url: '/items',
        body: '{"name":"1034"}',
        capture: { RESPONSE_ITEM: '/result/id' },
      },
      { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_ITEM}}' },
      // The one number in the fixture contract: the minimum length of an item name, 1.
      {
        kind: 'request',
        method: 'GET',
        url: '/openapi.json',
        capture: { RESPONSE_LENGTH: '/components/schemas/ItemInput/properties/name/minLength' },
      },
      { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_LENGTH}}' },
    ];
    expect((await replaySteps(session, steps)).ok).toBe(true);
    expect((await replaySteps(session, steps)).ok).toBe(true);
    const reads = fixture
      .hits()
      .filter((hit) => hit.method === 'GET' && hit.path.startsWith('/items/'))
      .map((hit) => hit.path);
    expect(reads).toEqual(['/items/3', '/items/1', '/items/4', '/items/1']);
    const { capture } = await driver.observe();
    expect(capture.kind === 'http' && JSON.parse(capture.exchange!.response!.body)).toEqual({
      result: { id: '1', name: 'Alpha', owner: 'a', workspace: 'ws-a' },
    });
    await driver.act({ kind: 'request', method: 'GET', url: '/items' });
    const listed = await driver.observe();
    const items = listed.capture.kind === 'http' ? JSON.parse(listed.capture.exchange!.response!.body).result : [];
    expect(items.map((item: { name: string }) => item.name)).toEqual(['Alpha', '1034', '1034']);
  } finally {
    await driver.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

// The missing metadata capture was collected during exploration, before an independent finding.
it.each([false, true])('replays an API finding with a required metadata capture: %s', async (required) => {
  const fixture = await startFixtureApi();
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-replay-dependencies-'));
  const vars = new Vars();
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
    timeoutMs: 1000,
    redact: (value) => vars.redact(value) as string,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url: fixture.url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const target: CaptureTarget = {
      capture: {},
      steps: [
        { kind: 'request', method: 'GET', url: '/items/absent', capture: { RESPONSE_METADATA: '/id' } },
        {
          kind: 'request',
          method: 'POST',
          url: '/items',
          body: required ? '{"name":"{{RESPONSE_METADATA}}"}' : '{"name":"independent"}',
          capture: { RESPONSE_ITEM: '/result/id' },
        },
        { kind: 'request', method: 'GET', url: '/items/${RESPONSE_ITEM}' },
      ],
    };
    let replayError: boolean | undefined;
    await captureTargets(
      session,
      {
        label: 'scripted',
        async run(task) {
          const call = (name: string, input: Record<string, unknown>) =>
            task.tools.find((tool) => tool.name === name)!.run(input);
          replayError = (await call('replay_issue_steps', { target: 1 })).isError;
          await call('capture_after', { target: 1, reached: !replayError, note: 'Replayed the recorded API steps' });
          await call('finish_retest', { summary: 'Finished' });
          return { stop: 'done', steps: 3, costUsd: 0 };
        },
      },
      [target],
      { system: '', prompt: '', replay: { windowMs: 200 } },
    );
    expect(Boolean(replayError)).toBe(required);
    expect(target.capture.reached).toBe(!required);
    expect(fixture.hits().filter((hit) => hit.method === 'POST' && hit.path === '/items')).toHaveLength(
      required ? 0 : 1,
    );
    if (!required) {
      expect(vars.resolve('{{RESPONSE_ITEM}}')).toBe('3');
      const observation = await driver.observe();
      expect(observation.capture.kind === 'http' && observation.capture.exchange?.request.path).toBe('/items/3');
    }
  } finally {
    await driver.close();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('resumes a required asynchronous capture without resubmitting the successful request', async () => {
  let completed = false;
  let submissions = 0;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST' && request.url === '/items') {
      submissions++;
      response.statusCode = 202;
      response.end(JSON.stringify({ status: 'processing' }));
    } else if (request.url === '/items') {
      response.end(JSON.stringify({ result: completed ? [{ id: 'task-1' }] : [] }));
    } else {
      response.end(JSON.stringify({ result: { id: 'task-1' } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-async-replay-'));
  const vars = new Vars();
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET', 'POST'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => value,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const target: CaptureTarget = {
      capture: {},
      steps: [
        { kind: 'request', method: 'POST', url: '/items', body: '{"name":"task"}' },
        { kind: 'request', method: 'GET', url: '/items', capture: { RESPONSE_TASK: '/result/0/id' } },
        { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_TASK}}' },
      ],
    };
    await captureTargets(
      session,
      {
        label: 'scripted',
        async run(task) {
          const call = (name: string, input: Record<string, unknown>) =>
            task.tools.find((tool) => tool.name === name)!.run(input);
          expect((await call('replay_issue_steps', { target: 1 })).isError).toBe(true);
          expect(vars.has('RESPONSE_TASK')).toBe(false);
          // Completion is controlled by the server, with no dependence on wall-clock sleeps.
          completed = true;
          expect((await call('replay_issue_steps', { target: 1, resume: true })).isError).not.toBe(true);
          await call('capture_after', { target: 1, reached: true, note: 'Task completed and replay resumed' });
          await call('finish_retest', { summary: 'Finished' });
          return { stop: 'done', steps: 4, costUsd: 0 };
        },
      },
      [target],
      { system: '', prompt: '', replay: { windowMs: 200 } },
    );
    expect(submissions).toBe(1);
    expect(target.capture.reached).toBe(true);
    expect(vars.resolve('{{RESPONSE_TASK}}')).toBe('task-1');
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('refreshes a successful trailing safe API read with resume=true without resubmitting earlier writes', async () => {
  let submissions = 0;
  let reads = 0;
  let status: 'running' | 'completed' = 'running';
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST' && request.url === '/items') {
      submissions++;
      response.statusCode = 202;
      response.end(JSON.stringify({ id: 'task-42' }));
    } else if (request.method === 'GET' && request.url === '/items/task-42') {
      reads++;
      response.end(JSON.stringify({ id: 'task-42', status }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-refresh-read-'));
  const vars = new Vars();
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET', 'POST'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => value,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const target: CaptureTarget = {
      capture: {},
      steps: [
        {
          kind: 'request',
          method: 'POST',
          url: '/items',
          body: '{"name":"task"}',
          capture: { RESPONSE_TASK: '/id' },
        },
        { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_TASK}}' },
      ],
    };
    const texts: string[] = [];
    await captureTargets(
      session,
      {
        label: 'scripted',
        async run(task) {
          const call = (name: string, input: Record<string, unknown>) =>
            task.tools.find((tool) => tool.name === name)!.run(input);
          const first = await call('replay_issue_steps', { target: 1 });
          expect(first.isError).not.toBe(true);
          texts.push(first.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n'));

          // Refresh while still running: repeats only the final GET, keeping the resume point active.
          const second = await call('replay_issue_steps', { target: 1, resume: true });
          expect(second.isError).not.toBe(true);
          texts.push(second.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n'));

          // Once the worker completes, a second refresh returns the completed response.
          status = 'completed';
          const third = await call('replay_issue_steps', { target: 1, resume: true });
          expect(third.isError).not.toBe(true);
          texts.push(third.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n'));

          await call('capture_after', { target: 1, reached: true, note: 'Refreshed final read after completion' });
          await call('finish_retest', { summary: 'Finished' });
          return { stop: 'done', steps: 5, costUsd: 0 };
        },
      },
      [target],
      { system: '', prompt: '', replay: { windowMs: 200 } },
    );
    expect(submissions).toBe(1);
    expect(reads).toBe(3);
    expect(texts[0]).toContain('"status": "running"');
    expect(texts[0]).toContain('resume=true');
    expect(texts[1]).toContain('"status": "running"');
    expect(texts[2]).toContain('"status": "completed"');
    expect(target.capture.reached).toBe(true);
    expect(target.capture.after).toBeDefined();
    const savedAfter = JSON.parse(await readFile(join(root, target.capture.after!), 'utf8')) as {
      response: { body: string };
    };
    expect(savedAfter.response.body).toContain('"status": "completed"');
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses resume=true after a successful API flow ending in a write', async () => {
  let submissions = 0;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'POST' && request.url === '/items') {
      submissions++;
      response.statusCode = 201;
      response.end(JSON.stringify({ id: `item-${submissions}` }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-no-refresh-write-'));
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET', 'POST'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => value,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      new Vars(),
      record.id,
      'explorer',
      driver,
    );
    const target: CaptureTarget = {
      capture: {},
      steps: [{ kind: 'request', method: 'POST', url: '/items', body: '{"name":"write"}' }],
    };
    let resumedError = false;
    await captureTargets(
      session,
      {
        label: 'scripted',
        async run(task) {
          const call = (name: string, input: Record<string, unknown>) =>
            task.tools.find((tool) => tool.name === name)!.run(input);
          expect((await call('replay_issue_steps', { target: 1 })).isError).not.toBe(true);
          const retry = await call('replay_issue_steps', { target: 1, resume: true });
          resumedError = retry.isError === true;
          await call('capture_after', { target: 1, reached: true, note: 'Write completed once' });
          await call('finish_retest', { summary: 'Finished' });
          return { stop: 'done', steps: 4, costUsd: 0 };
        },
      },
      [target],
      { system: '', prompt: '', replay: { windowMs: 200 } },
    );
    expect(resumedError).toBe(true);
    expect(submissions).toBe(1);
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('widens small pagination limits and finds shifted array-indexed captures', () => {
  expect(widenPaginationLimit('/channels/ch-1/events?limit=6&order=desc')).toBe(
    '/channels/ch-1/events?limit=100&order=desc',
  );
  expect(widenPaginationLimit('/channels/ch-1/events?limit=150')).toBe('/channels/ch-1/events?limit=150');
  expect(widenPaginationLimit('/channels/ch-1/events')).toBe('/channels/ch-1/events');

  const payload = {
    result: {
      events: Array.from({ length: 12 }, (_, idx) =>
        idx === 9 ? { type: 'ThreadCreateEvent', created_thread_id: 'thrd-9' } : { type: 'MessageEvent' },
      ),
    },
  };
  expect(resolveShiftedPointer(payload, '/result/events/3/created_thread_id')).toBe(
    '/result/events/9/created_thread_id',
  );
});

it('recovers a Task handoff event that moved past the recorded limit window on resume without re-posting', async () => {
  let completed = false;
  let submissions = 0;
  const seenLimits: number[] = [];
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'POST' && parsed.pathname === '/items') {
      submissions++;
      response.statusCode = 202;
      response.end(JSON.stringify({ status: 'processing' }));
    } else if (request.method === 'GET' && parsed.pathname === '/items') {
      const limit = Number(parsed.searchParams.get('limit') ?? '6');
      seenLimits.push(limit);
      const events = Array.from({ length: 12 }, (_, idx) =>
        completed && idx === 9
          ? { type: 'ThreadCreateEvent', created_thread_id: 'thrd-handoff-9' }
          : { type: 'MessageEvent' },
      );
      response.end(JSON.stringify({ result: { events: events.slice(0, limit) } }));
    } else if (request.method === 'GET' && parsed.pathname === '/items/thrd-handoff-9') {
      response.end(JSON.stringify({ id: 'thrd-handoff-9', status: 'completed' }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-shifted-handoff-'));
  const vars = new Vars();
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET', 'POST'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => value,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const target: CaptureTarget = {
      capture: {},
      steps: [
        { kind: 'request', method: 'POST', url: '/items', body: '{"name":"handoff"}' },
        {
          kind: 'request',
          method: 'GET',
          url: '/items?limit=6',
          capture: { RESPONSE_THREAD: '/result/events/3/created_thread_id' },
        },
        { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_THREAD}}' },
      ],
    };
    let finalText = '';
    await captureTargets(
      session,
      {
        label: 'scripted',
        async run(task) {
          const call = (name: string, input: Record<string, unknown>) =>
            task.tools.find((tool) => tool.name === name)!.run(input);
          expect((await call('replay_issue_steps', { target: 1 })).isError).toBe(true);
          completed = true;
          const resumed = await call('replay_issue_steps', { target: 1, resume: true });
          expect(resumed.isError).not.toBe(true);
          finalText = resumed.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
          await call('capture_after', { target: 1, reached: true, note: 'Recovered moved handoff event' });
          await call('finish_retest', { summary: 'Finished' });
          return { stop: 'done', steps: 4, costUsd: 0 };
        },
      },
      [target],
      { system: '', prompt: '', replay: { windowMs: 200 } },
    );
    expect(submissions).toBe(1);
    expect(seenLimits).toContain(100);
    expect(vars.resolve('{{RESPONSE_THREAD}}')).toBe('thrd-handoff-9');
    expect(finalText).toContain('"status": "completed"');
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('continues past a failed read after a helper read recovers the missing capture without re-posting', async () => {
  let submissions = 0;
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'POST' && parsed.pathname === '/items') {
      submissions++;
      response.statusCode = 202;
      response.end(JSON.stringify({ status: 'processing' }));
    } else if (request.method === 'GET' && parsed.pathname === '/items') {
      // Custom query parameter name ("window") not widened automatically.
      const windowSize = Number(parsed.searchParams.get('window') ?? '6');
      const events = Array.from({ length: 12 }, (_, idx) =>
        idx === 9 ? { type: 'ThreadCreateEvent', created_thread_id: 'thrd-manual-9' } : { type: 'MessageEvent' },
      );
      response.end(JSON.stringify({ result: { events: events.slice(0, windowSize) } }));
    } else if (request.method === 'GET' && parsed.pathname === '/items/thrd-manual-9') {
      response.end(JSON.stringify({ id: 'thrd-manual-9', status: 'completed' }));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-manual-handoff-'));
  const vars = new Vars();
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET', 'POST'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => value,
  });
  try {
    const workspace = new Workspace(root);
    const now = new Date().toISOString();
    await workspace.saveRoutine({
      version: 1,
      id: 'read-events-wide',
      platform: 'api',
      description: 'Read 80 channel events to recover a moved handoff',
      createdAt: now,
      updatedAt: now,
      steps: [
        {
          kind: 'request',
          method: 'GET',
          url: '/items?window=80',
          capture: { RESPONSE_THREAD: '/result/events/9/created_thread_id' },
        },
      ],
    });
    const record = await workspace.startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const target: CaptureTarget = {
      capture: {},
      steps: [
        { kind: 'request', method: 'POST', url: '/items', body: '{"name":"handoff"}' },
        {
          kind: 'request',
          method: 'GET',
          url: '/items?window=6',
          capture: { RESPONSE_THREAD: '/result/events/3/created_thread_id' },
        },
        { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_THREAD}}' },
      ],
    };
    let finalText = '';
    await captureTargets(
      session,
      {
        label: 'scripted',
        async run(task) {
          const call = (name: string, input: Record<string, unknown>) =>
            task.tools.find((tool) => tool.name === name)!.run(input);
          expect((await call('replay_issue_steps', { target: 1 })).isError).toBe(true);
          expect((await call('run_routine', { id: 'read-events-wide' })).isError).not.toBe(true);
          const resumed = await call('replay_issue_steps', { target: 1, resume: true });
          expect(resumed.isError).not.toBe(true);
          finalText = resumed.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
          await call('capture_after', { target: 1, reached: true, note: 'Resumed continuation after helper routine' });
          await call('finish_retest', { summary: 'Finished' });
          return { stop: 'done', steps: 5, costUsd: 0 };
        },
      },
      [target],
      { system: '', prompt: '', replay: { windowMs: 200 } },
    );
    expect(submissions).toBe(1);
    expect(vars.resolve('{{RESPONSE_THREAD}}')).toBe('thrd-manual-9');
    expect(finalText).toContain('"status": "completed"');
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('still refuses shifted captures that point to credential fields', async () => {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ result: { events: [{ type: 'other' }, { token: 'secret-token-value' }] } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-shifted-cred-'));
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => value,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      new Vars(),
      record.id,
      'explorer',
      driver,
    );
    const result = await replaySteps(session, [
      { kind: 'request', method: 'GET', url: '/items', capture: { RESPONSE_SECRET: '/result/events/0/token' } },
    ]);
    expect(result.ok).toBe(false);
    expect(session.vars.has('RESPONSE_SECRET')).toBe(false);
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps captures from one recorded array element together when that event shifts beyond the page', async () => {
  const continuations: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname === '/items') {
      const events = Array.from({ length: 12 }, (_, index) =>
        index === 9 ? { id: 'handoff-event', created_thread_id: 'handoff-thread' } : { id: `message-${index}` },
      );
      response.end(JSON.stringify({ result: { events: events.slice(0, Number(parsed.searchParams.get('limit'))) } }));
    } else {
      continuations.push(parsed.pathname);
      response.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-capture-group-'));
  const vars = new Vars();
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => vars.redact(value) as string,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const result = await replaySteps(session, [
      {
        kind: 'request',
        method: 'GET',
        url: '/items?limit=6',
        capture: {
          RESPONSE_EVENT: '/result/events/3/id',
          RESPONSE_THREAD: '/result/events/3/created_thread_id',
        },
      },
      { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_EVENT}}/{{RESPONSE_THREAD}}' },
    ]);
    expect(result).toMatchObject({ ok: true, degraded: true });
    expect(continuations).toEqual(['/items/handoff-event/handoff-thread']);
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps distinct shifted array-element capture groups on distinct elements', async () => {
  // Overlapping uniform shift (+3): recorded 1 -> 4 and recorded 4 -> 7, even when declared out of index order.
  const overlapping = {
    result: {
      events: Array.from({ length: 10 }, (_, index) =>
        index === 4
          ? { id: 'ev-A', created_thread_id: 'thrd-A' }
          : index === 7
            ? { id: 'ev-B', created_thread_id: 'thrd-B' }
            : { type: 'MessageEvent' },
      ),
    },
  };
  expect(
    resolveShiftedPointers(overlapping, {
      RESPONSE_B: '/result/events/4/created_thread_id',
      RESPONSE_A: '/result/events/1/created_thread_id',
    }),
  ).toEqual({
    RESPONSE_A: '/result/events/4/created_thread_id',
    RESPONSE_B: '/result/events/7/created_thread_id',
  });

  // When only one matching element exists, refuse recovery instead of duplicating it across both groups.
  const singleMatch = {
    result: {
      events: [{ type: 'MessageEvent' }, { type: 'MessageEvent' }, { id: 'ev-A', created_thread_id: 'thrd-A' }],
    },
  };
  expect(
    resolveShiftedPointers(singleMatch, {
      RESPONSE_A: '/result/events/1/created_thread_id',
      RESPONSE_B: '/result/events/4/created_thread_id',
    }),
  ).toBeUndefined();

  const continuations: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (parsed.pathname === '/items') {
      const events = Array.from({ length: 12 }, (_, index) =>
        index === 2
          ? { type: 'ThreadCreateEvent', id: 'ev-A', created_thread_id: 'thrd-A' }
          : index === 9
            ? { type: 'ThreadCreateEvent', id: 'ev-B', created_thread_id: 'thrd-B' }
            : { type: 'MessageEvent' },
      );
      response.end(JSON.stringify({ result: { events: events.slice(0, Number(parsed.searchParams.get('limit'))) } }));
    } else {
      continuations.push(parsed.pathname);
      response.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server');
  const url = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-two-shifted-groups-'));
  const vars = new Vars();
  const driver = new ApiDriver({
    url,
    credentials: { self: {} },
    policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
      url,
      methods: ['GET'],
      deny: [],
      disposable: false,
    }),
    pacer: new Pacer({ perMinute: 60_000 }),
    timeoutMs: 1000,
    redact: (value) => vars.redact(value) as string,
  });
  try {
    const record = await new Workspace(root).startSession('explorer');
    const session = new AgentSession(
      root,
      parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
      vars,
      record.id,
      'explorer',
      driver,
    );
    const result = await replaySteps(session, [
      {
        kind: 'request',
        method: 'GET',
        url: '/items?limit=6',
        capture: {
          RESPONSE_A_THREAD: '/result/events/1/created_thread_id',
          RESPONSE_B_THREAD: '/result/events/4/created_thread_id',
        },
      },
      { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_A_THREAD}}/{{RESPONSE_B_THREAD}}' },
    ]);
    expect(result).toMatchObject({ ok: true, degraded: true });
    expect(continuations).toEqual(['/items/thrd-A/thrd-B']);
  } finally {
    await driver.close();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'resumes after a wider read refreshes an unchanged required capture (thread seeded: %s)',
  async (seedThread) => {
    let submissions = 0;
    const continuations: string[] = [];
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (request.method === 'POST') {
        submissions++;
        response.end(JSON.stringify({ status: 'processing' }));
      } else if (parsed.pathname === '/items') {
        const events = Array.from({ length: 12 }, (_, index) =>
          index === 9 ? { created_thread_id: 'thread-9' } : { type: 'message' },
        );
        response.end(
          JSON.stringify({
            result: { channel_id: 'channel-1', events: events.slice(0, Number(parsed.searchParams.get('window'))) },
          }),
        );
      } else {
        continuations.push(parsed.pathname);
        response.end(JSON.stringify({ status: 'completed' }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server');
    const url = `http://127.0.0.1:${address.port}`;
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-manual-refresh-'));
    const vars = new Vars();
    vars.capture({ RESPONSE_CHANNEL: 'channel-1', ...(seedThread ? { RESPONSE_THREAD: 'thread-9' } : {}) });
    const driver = new ApiDriver({
      url,
      credentials: { self: {} },
      policy: requestPolicy(buildContract(await loadSpec({ file: fixtureSpecPath }), {}), {
        url,
        methods: ['GET', 'POST'],
        deny: [],
        disposable: false,
      }),
      pacer: new Pacer({ perMinute: 60_000 }),
      timeoutMs: 1000,
      redact: (value) => vars.redact(value) as string,
    });
    try {
      const record = await new Workspace(root).startSession('explorer');
      const session = new AgentSession(
        root,
        parseConfig({ version: 1, app: { platform: 'api', connect: { url } } }),
        vars,
        record.id,
        'explorer',
        driver,
      );
      const target: CaptureTarget = {
        capture: {},
        steps: [
          { kind: 'request', method: 'POST', url: '/items', body: '{}' },
          {
            kind: 'request',
            method: 'GET',
            url: '/items?window=6',
            capture: { RESPONSE_CHANNEL: '/result/channel_id', RESPONSE_THREAD: '/result/events/3/created_thread_id' },
          },
          { kind: 'request', method: 'GET', url: '/items/{{RESPONSE_CHANNEL}}/{{RESPONSE_THREAD}}' },
        ],
      };
      await captureTargets(
        session,
        {
          label: 'scripted',
          async run(task) {
            const call = (name: string, input: Record<string, unknown>) =>
              task.tools.find((tool) => tool.name === name)!.run(input);
            expect((await call('replay_issue_steps', { target: 1 })).isError).toBe(true);
            expect(
              (
                await call('request', {
                  method: 'GET',
                  url: '/items?window=80',
                  capture: {
                    RESPONSE_CHANNEL: '/result/channel_id',
                    RESPONSE_THREAD: '/result/events/9/created_thread_id',
                  },
                })
              ).isError,
            ).not.toBe(true);
            const resumed = await call('replay_issue_steps', { target: 1, resume: true });
            expect(resumed.isError).not.toBe(true);
            await call('capture_after', { target: 1, reached: true, note: 'Continued after refreshing captures' });
            await call('finish_retest', { summary: 'Finished' });
            return { stop: 'done', steps: 5, costUsd: 0 };
          },
        },
        [target],
        { system: '', prompt: '', replay: { windowMs: 200 } },
      );
      expect(continuations).toEqual(['/items/channel-1/thread-9']);
      expect(submissions).toBe(1);
    } finally {
      await driver.close();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      await rm(root, { recursive: true, force: true });
    }
  },
);
