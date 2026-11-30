import { describe, expect, it } from 'vitest';
import { cliPreset } from './agents.js';

describe('cliPreset', () => {
  it('starts a codex explorer and judge without the operator’s own MCP servers', () => {
    for (const role of ['explorer', 'judge'] as const) {
      expect(cliPreset('codex', role)).toContain('--ignore-user-config');
    }
  });

  it('leaves the codex fixer on the operator’s configuration', () => {
    expect(cliPreset('codex', 'fixer')).not.toContain('--ignore-user-config');
  });
});
