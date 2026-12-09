import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseConfig } from '@bugpatrol/core';
import { expect, it } from 'vitest';
import type { Gh } from './github.js';
import { reviewPullRequest } from './roles/review.js';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd })).stdout.trim();

const examples = [
  {
    name: 'list paragraph with lazy continuation',
    text: '- Example paragraph\nlazy continuation\n    ```md\n    Closes #99\n    ```',
  },
  {
    name: 'quoted list paragraph with lazy continuation',
    text: '> - Example paragraph\n> lazy continuation\n>     ```md\n>     Closes #99\n>     ```',
  },
  {
    name: 'quoted list paragraph with unquoted lazy continuation',
    text: '> - Example paragraph\nlazy continuation\n>     ```md\n>     Closes #99\n>     ```',
  },
  {
    name: 'nested list paragraph with lazy continuation',
    text: '- Outer\n  - Inner paragraph\nlazy continuation\n    ```md\n    Closes #99\n    ```',
  },
  {
    name: 'ordered list paragraph with lazy continuation',
    text: '1. Example paragraph\n  lazy continuation\n     ~~~md\n     Closes #99\n     ~~~',
  },
];

it.each(examples.flatMap((example) => ['body', 'commit'].map((source) => ({ ...example, source }))))(
  'excludes fenced examples after a $name in the $source from closing issues',
  async ({ text, source }) => {
    const root = await mkdtemp(join(tmpdir(), 'bugpatrol-review-fences-'));
    try {
      const origin = join(root, 'origin.git');
      const checkout = join(root, 'source');
      await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
      await git(root, 'init', '-q', '-b', 'main', checkout);
      for (const [key, value] of [
        ['user.email', 'test@example.com'],
        ['user.name', 'Bugpatrol Test'],
        ['commit.gpgsign', 'false'],
        ['core.hooksPath', '/dev/null'],
      ])
        await git(checkout, 'config', key!, value!);
      await writeFile(join(checkout, 'settings.txt'), 'before\n');
      await git(checkout, 'add', '-A');
      await git(checkout, 'commit', '-q', '-m', 'initial');
      await git(checkout, 'remote', 'add', 'origin', origin);
      await git(checkout, 'push', '-q', 'origin', 'main');
      await git(checkout, 'checkout', '-q', '-b', 'feature');
      await writeFile(join(checkout, 'settings.txt'), 'after\n');
      await git(checkout, 'commit', '-q', '-am', source === 'commit' ? `Document examples\n\n${text}` : 'Update');
      const head = await git(checkout, 'rev-parse', 'HEAD');
      await git(checkout, 'push', '-q', 'origin', 'feature:refs/pull/7/head');
      await git(checkout, 'checkout', '-q', 'main');

      const issueReads: number[] = [];
      const gh: Gh = async (args) => {
        if (args[0] === 'pr') throw new Error('GraphQL: API rate limit already exceeded');
        if (args[0] === 'api' && args[1] === 'repos/o/r/pulls/7')
          return JSON.stringify({
            title: 'Document examples',
            body: source === 'body' ? `${text}\n\nFixes #12` : 'Fixes #12',
            html_url: 'https://github.com/o/r/pull/7',
            base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
            head: { sha: head, repo: { id: 1 } },
          });
        const issue = /^repos\/o\/r\/issues\/(\d+)$/.exec(args[1] ?? '');
        if (args[0] === 'api' && issue) {
          const number = Number(issue[1]);
          issueReads.push(number);
          return JSON.stringify({ number, title: `Issue ${number}`, body: 'Issue details.' });
        }
        throw new Error(`Unexpected gh ${args.join(' ')}`);
      };
      const config = parseConfig({
        version: 1,
        app: { source: 'source', connect: { url: 'fake://home' } },
        agents: { github: { enabled: false, repo: 'o/r' }, review: { claims: true } },
      });
      const inspected = new Error('Stop after inspecting the claims input');
      let prompt = '';
      // Stop at the model boundary: only metadata and the actual claims input are under test.
      await expect(
        reviewPullRequest(root, config, 7, {
          gh,
          dryRun: true,
          createRuntime: () => ({
            label: 'inspect-claims',
            async run(task) {
              prompt = task.prompt;
              throw inspected;
            },
          }),
        }),
      ).rejects.toBe(inspected);
      expect(issueReads).toEqual([12]);
      const issues = prompt.split('ISSUES THAT IT CLOSES\n')[1]?.split('\n\nDIFF')[0];
      expect(issues).toContain('ISSUE #12: Issue 12');
      expect(issues).not.toContain('ISSUE #99: Issue 99');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it('keeps closing references on lazy list continuations while excluding the following fenced block', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-review-fences-'));
  try {
    const origin = join(root, 'origin.git');
    const checkout = join(root, 'source');
    await git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    await git(root, 'init', '-q', '-b', 'main', checkout);
    for (const [key, value] of [
      ['user.email', 'test@example.com'],
      ['user.name', 'Bugpatrol Test'],
      ['commit.gpgsign', 'false'],
      ['core.hooksPath', '/dev/null'],
    ])
      await git(checkout, 'config', key!, value!);
    await writeFile(join(checkout, 'settings.txt'), 'before\n');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-q', '-m', 'initial');
    await git(checkout, 'remote', 'add', 'origin', origin);
    await git(checkout, 'push', '-q', 'origin', 'main');
    await git(checkout, 'checkout', '-q', '-b', 'feature');
    await writeFile(join(checkout, 'settings.txt'), 'after\n');
    await git(checkout, 'commit', '-q', '-am', 'Update');
    const head = await git(checkout, 'rev-parse', 'HEAD');
    await git(checkout, 'push', '-q', 'origin', 'feature:refs/pull/7/head');
    await git(checkout, 'checkout', '-q', 'main');

    const issueReads: number[] = [];
    const gh: Gh = async (args) => {
      if (args[0] === 'pr') throw new Error('GraphQL: API rate limit already exceeded');
      if (args[0] === 'api' && args[1] === 'repos/o/r/pulls/7')
        return JSON.stringify({
          title: 'Document examples',
          body: '- Real change\nFixes #12\n    ```md\n    Closes #99\n    ```',
          html_url: 'https://github.com/o/r/pull/7',
          base: { ref: 'main', repo: { id: 1, full_name: 'o/r' } },
          head: { sha: head, repo: { id: 1 } },
        });
      const issue = /^repos\/o\/r\/issues\/(\d+)$/.exec(args[1] ?? '');
      if (args[0] === 'api' && issue) {
        const number = Number(issue[1]);
        issueReads.push(number);
        return JSON.stringify({ number, title: `Issue ${number}`, body: 'Issue details.' });
      }
      throw new Error(`Unexpected gh ${args.join(' ')}`);
    };
    const config = parseConfig({
      version: 1,
      app: { source: 'source', connect: { url: 'fake://home' } },
      agents: { github: { enabled: false, repo: 'o/r' }, review: { claims: true } },
    });
    const inspected = new Error('Stop after inspecting the claims input');
    let prompt = '';
    await expect(
      reviewPullRequest(root, config, 7, {
        gh,
        dryRun: true,
        createRuntime: () => ({
          label: 'inspect-claims',
          async run(task) {
            prompt = task.prompt;
            throw inspected;
          },
        }),
      }),
    ).rejects.toBe(inspected);
    expect(issueReads).toEqual([12]);
    const issues = prompt.split('ISSUES THAT IT CLOSES\n')[1]?.split('\n\nDIFF')[0];
    expect(issues).toContain('ISSUE #12: Issue 12');
    expect(issues).not.toContain('ISSUE #99: Issue 99');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
