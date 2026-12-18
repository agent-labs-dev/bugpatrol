import { accessSync, constants } from 'node:fs';
import { basename, delimiter, join } from 'node:path';

/** The first word of a shell command that names a program, past any `NAME=value`. */
export function commandProgram(command: string): string | undefined {
  return command
    .trim()
    .split(/\s+/)
    .find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
}

export function isOpencode(program: string): boolean {
  return basename(program) === 'opencode';
}

/** Provider credentials that make the Claude CLI bill an API account in place of the signed-in plan. */
const CLAUDE_PROVIDER_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

/**
 * The environment an agent CLI starts with. The Claude CLI uses a provider key
 * in the environment before its own login, so the app under test's key would
 * silently take over the review. A command that wants a key sets it itself
 * (`ANTHROPIC_API_KEY=... claude`).
 */
export function agentEnv(program: string | undefined, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!program || basename(program) !== 'claude') return env;
  const kept = { ...env };
  for (const key of CLAUDE_PROVIDER_KEYS) delete kept[key];
  return kept;
}

/** Names the provider keys that an agent CLI will not receive from the environment, if any are set. */
export function withheldKeys(program: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!program || basename(program) !== 'claude') return [];
  return CLAUDE_PROVIDER_KEYS.filter((key) => env[key]);
}

export function isCodex(program: string): boolean {
  return basename(program) === 'codex';
}

export function onPath(program: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const candidates = program.includes('/')
    ? [program]
    : (env.PATH ?? '').split(delimiter).map((dir) => join(dir, program));
  return candidates.some((file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
