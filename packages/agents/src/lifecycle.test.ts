import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFixtureApi } from '@bugpatrol/api-fixture';
import { appSchema, InfrastructureError } from '@bugpatrol/core';
import { describe, expect, it, vi } from 'vitest';
import { startApp } from './lifecycle.js';
import { Vars } from './vars.js';

describe('startApp', () => {
  it('captures values for later commands and keeps a ready background process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-life-'));
    const vars = new Vars();
    const emitted: string[] = [];
    try {
      const app = appSchema.parse({
        setup: [
          { run: 'echo "CDP :9624"', capture: { CDP_PORT: 'CDP :(\\d+)' } },
          { run: 'test "${CDP_PORT}" = 9624' },
          { run: 'echo READY; sleep 20', background: true, readyWhen: 'READY', timeoutMs: 1000 },
        ],
        teardown: [{ run: 'echo goodbye' }, { run: 'exit 2' }],
      });
      const running = await startApp(app, { root, vars, emit: (line) => emitted.push(line) });
      expect(vars.resolve('{{CDP_PORT}}')).toBe('9624');
      await expect(running.stop()).resolves.toBeUndefined();
      expect(emitted.some((line) => line.includes('Teardown: ran'))).toBe(true);
      expect(emitted).toContain('Teardown output:\ngoodbye');
      expect(emitted.some((line) => line.includes('failed'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('says when the server stopped, and not for a launcher that left after setup or a stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-life-'));
    const emitted: string[] = [];
    try {
      const app = appSchema.parse({
        setup: [
          { run: 'echo $$ > server.pid; echo UP; exec sleep 20', background: true, readyWhen: 'UP', timeoutMs: 1000 },
          // A launcher, as `docker compose up -d`: it says the app is ready and leaves with exit 0 after setup.
          {
            run: 'echo $$ > launcher.pid; echo LAUNCHED; sleep 0.3',
            background: true,
            readyWhen: 'LAUNCHED',
            timeoutMs: 1000,
          },
        ],
      });
      const running = await startApp(app, { root, vars: new Vars(), emit: (line) => emitted.push(line) });
      const launcher = Number(await readFile(join(root, 'launcher.pid'), 'utf8'));
      await vi.waitFor(() => expect(() => process.kill(launcher, 0)).toThrow());
      expect(running.serverDown()).toBeUndefined();
      const before = new Date().toISOString();
      process.kill(Number(await readFile(join(root, 'server.pid'), 'utf8')), 'SIGKILL');
      await vi.waitFor(() => expect(running.serverDown()).toBeDefined());
      expect(running.serverDown()).toEqual({
        at: expect.any(String),
        reason: 'the background setup command `echo $$ > server.pid; echo UP; exec sleep 20` exited (signal SIGKILL)',
      });
      expect(running.serverDown()!.at >= before).toBe(true);
      expect(emitted).toContain(`The app's server stopped: ${running.serverDown()!.reason}`);
      await running.stop();

      // A server that the run itself stops did not die.
      const again = await startApp(app, { root, vars: new Vars() });
      await again.stop();
      expect(again.serverDown()).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('says when a server failed after its readiness, while setup still ran', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-life-'));
    try {
      const app = appSchema.parse({
        setup: [{ run: 'echo UP; exit 3', background: true, readyWhen: 'UP', timeoutMs: 1000 }, { run: 'sleep 0.3' }],
      });
      const running = await startApp(app, { root, vars: new Vars() });
      await vi.waitFor(() =>
        expect(running.serverDown()?.reason).toBe('the background setup command `echo UP; exit 3` exited (exit 3)'),
      );
      await running.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('saves diagnostics emitted when a background setup times out', async () => {
    const app = appSchema.parse({
      setup: [
        {
          run: "trap 'echo final-diagnostic; exit 0' TERM; echo starting; sleep 20",
          background: true,
          readyWhen: '^READY$',
          timeoutMs: 300,
        },
      ],
    });
    const saved: string[] = [];
    await expect(
      startApp(app, {
        root: process.cwd(),
        vars: new Vars(),
        saveSetupFailure: async (output) => {
          saved.push(output);
          return 'setup.log';
        },
      }),
    ).rejects.toThrow('timed out waiting for ready output');
    expect(saved).toEqual([expect.stringContaining('final-diagnostic')]);
  });

  it('gives a deny-only app one blocked-request log for the run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-life-'));
    const emitted: string[] = [];
    try {
      const app = appSchema.parse({
        platform: 'web',
        connect: { url: 'http://127.0.0.1:3000', deny: ['POST /billing/**'] },
      });
      const running = await startApp(app, { root, vars: new Vars(), emit: (line) => emitted.push(line) });
      expect(running.writes).toBeDefined();
      await running.stop();
      expect(emitted).toContain('Bugpatrol blocked 0 request(s) in this run');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('leaves a public capture out of redaction, and warns about a short secret capture', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-life-'));
    const vars = new Vars();
    const emitted: string[] = [];
    try {
      const app = appSchema.parse({
        setup: [
          {
            run: 'echo "Terminal 60 18 pin 42"',
            capture: { TUI_COLS: 'Terminal (\\d+)', TUI_ROWS: 'Terminal \\d+ (\\d+)', PIN: 'pin (\\d+)' },
            public: ['TUI_COLS', 'TUI_ROWS'],
          },
        ],
      });
      const running = await startApp(app, { root, vars, emit: (line) => emitted.push(line) });
      expect(vars.resolve('{{TUI_COLS}}x{{TUI_ROWS}}')).toBe('60x18');
      expect(vars.redact('\u001b[2;18m 60 cols, pin 42')).toBe('\u001b[2;18m 60 cols, pin {{PIN}}');
      expect(emitted.filter((line) => line.includes('short'))).toEqual([
        expect.stringMatching(/PIN is 2 characters long.*public/),
      ]);
      await running.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a public name that the command does not capture', () => {
    expect(() => appSchema.parse({ setup: [{ run: 'true', capture: {}, public: ['NOPE'] }] })).toThrow(/NOPE/);
  });

  it('loads the contract of an api app from the running app, after setup', async () => {
    const fixture = await startFixtureApi();
    try {
      const port = new URL(fixture.url).port;
      const app = appSchema.parse({
        platform: 'api',
        setup: [{ run: `echo "listening on ${port}"`, capture: { API_PORT: 'listening on (\\d+)' } }],
        connect: { url: 'http://127.0.0.1:{{API_PORT}}', spec: '/openapi.json' },
      });
      const running = await startApp(app, { root: process.cwd(), vars: new Vars() });
      expect(running.contract?.endpoints.map((endpoint) => endpoint.key)).toContain('POST /admin/wipe');
      expect(fixture.hits()).toEqual([{ method: 'GET', path: '/openapi.json' }]);
      // No spec and no inventory: a contract without endpoints, so only reads go out.
      const bare = appSchema.parse({ platform: 'api', connect: { url: fixture.url } });
      expect((await startApp(bare, { root: process.cwd(), vars: new Vars() })).contract?.endpoints).toEqual([]);
      expect((await startApp(appSchema.parse({}), { root: process.cwd(), vars: new Vars() })).contract).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  it('redacts failure output', async () => {
    const vars = new Vars();
    vars.set('TOKEN', 'secret-value');
    const app = appSchema.parse({ setup: [{ run: 'echo secret-value; exit 3' }] });
    await expect(startApp(app, { root: process.cwd(), vars })).rejects.toBeInstanceOf(InfrastructureError);
    await expect(startApp(app, { root: process.cwd(), vars })).rejects.toThrow('{{TOKEN}}');
  });

  it('runs the teardown when a setup command fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-teardown-'));
    try {
      const app = appSchema.parse({
        setup: [{ run: 'echo up > state' }, { run: 'exit 2' }],
        teardown: [{ run: 'echo down > state' }],
      });
      await expect(startApp(app, { root, vars: new Vars() })).rejects.toBeInstanceOf(InfrastructureError);
      expect((await readFile(join(root, 'state'), 'utf8')).trim()).toBe('down');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('swaps only source commands into the worktree and sets BUGPATROL_SOURCE for every command', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-source-'));
    const source = join(root, 'source');
    const worktree = join(root, 'fix');
    const other = join(root, 'other');
    const { mkdir } = await import('node:fs/promises');
    try {
      await Promise.all([mkdir(source), mkdir(worktree), mkdir(other)]);
      const app = appSchema.parse({
        source: 'source',
        setup: [
          { run: 'pwd > source-cwd; echo "$BUGPATROL_SOURCE" > source-env', cwd: './source' },
          { run: 'pwd > other-cwd; echo "$BUGPATROL_SOURCE" > other-env', cwd: 'other' },
        ],
      });
      await (await startApp(app, { root, vars: new Vars(), source: worktree })).stop();
      expect((await readFile(join(worktree, 'source-cwd'), 'utf8')).trim()).toBe(await realpath(worktree));
      expect((await readFile(join(other, 'other-cwd'), 'utf8')).trim()).toBe(await realpath(other));
      expect((await readFile(join(other, 'other-env'), 'utf8')).trim()).toBe(worktree);
      await (await startApp(app, { root, vars: new Vars() })).stop();
      expect((await readFile(join(source, 'source-env'), 'utf8')).trim()).toBe(source);
      expect((await readFile(join(other, 'other-env'), 'utf8')).trim()).toBe(source);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('drains stdout before resolving fast setup captures across repeated runs (#223)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-capture-drain-'));
    try {
      const app = appSchema.parse({
        setup: [{ run: 'printf "CDP :9222\\n"', capture: { CDP_PORT: 'CDP :(\\d+)' } }],
      });
      for (let i = 0; i < 20; i++) {
        const vars = new Vars();
        const running = await startApp(app, { root, vars });
        try {
          expect(vars.resolve('http://127.0.0.1:{{CDP_PORT}}')).toBe('http://127.0.0.1:9222');
        } finally {
          await running.stop();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('waits for both readyWhen and captures on background setup commands (#223)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-bg-capture-'));
    try {
      const vars = new Vars();
      const app = appSchema.parse({
        setup: [
          {
            run: 'echo READY; sleep 0.05; echo "CDP :9333"; sleep 10',
            background: true,
            readyWhen: 'READY',
            capture: { CDP_PORT: 'CDP :(\\d+)' },
            timeoutMs: 2000,
          },
        ],
      });
      const running = await startApp(app, { root, vars });
      try {
        expect(vars.resolve('{{CDP_PORT}}')).toBe('9333');
      } finally {
        await running.stop();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails setup loudly with a clear reason when a declared capture produces nothing (#223)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-missing-capture-'));
    try {
      const emptyApp = appSchema.parse({
        setup: [{ run: 'true', capture: { CDP_PORT: 'CDP :(\\d+)' } }],
      });
      await expect(startApp(emptyApp, { root, vars: new Vars() })).rejects.toThrow(
        /capture CDP_PORT produced nothing \(command produced no output\)/,
      );

      const mismatchApp = appSchema.parse({
        setup: [{ run: 'echo "unrelated line"', capture: { CDP_PORT: 'CDP :(\\d+)' } }],
      });
      await expect(startApp(mismatchApp, { root, vars: new Vars() })).rejects.toThrow(
        /capture CDP_PORT produced nothing \(command output did not match its capture pattern\)/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('handles a capture-only background spawn failure without an unhandled rejection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-bg-spawn-fail-'));
    try {
      const app = appSchema.parse({
        setup: [
          {
            run: 'echo "CDP :9333"',
            cwd: 'missing-directory',
            background: true,
            capture: { CDP_PORT: 'CDP :(\\d+)' },
          },
        ],
        teardown: [{ run: 'echo cleaned > cleanup' }],
      });
      await expect(startApp(app, { root, vars: new Vars() })).rejects.toBeInstanceOf(InfrastructureError);
      expect((await readFile(join(root, 'cleanup'), 'utf8')).trim()).toBe('cleaned');
      await new Promise<void>((done) => setImmediate(done));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
