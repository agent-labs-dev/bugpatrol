import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { runVerifyCommand } from './fixer.js';

it('kills a timed-out verify descendant even when it ignores SIGTERM and redirects its output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bugpatrol-verify-group-'));
  let pid: number | undefined;
  try {
    await writeFile(
      join(root, 'worker.cjs'),
      `const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync('worker.pid', String(process.pid));
setTimeout(() => fs.writeFileSync('survived', 'still running'), 6500);
setInterval(() => {}, 1000);
`,
    );
    const result = await runVerifyCommand('node worker.cjs >/dev/null 2>&1 & wait', root, 1000);
    expect(result).toMatchObject({ ok: false, outcome: 'verify-timeout' });
    pid = Number(await readFile(join(root, 'worker.pid'), 'utf8'));
    await sleep(1000);
    expect(existsSync(join(root, 'survived'))).toBe(false);
    expect(() => process.kill(pid!, 0)).toThrow();
  } finally {
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
