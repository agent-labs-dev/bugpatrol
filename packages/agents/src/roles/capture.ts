import { type Evidence, formatHttpExchange, type RetestCapture, type RoutineStep } from '@bugpatrol/core';
import { captureParts, evidenceParts } from '../evidence.js';
import { captureDependencies, type replayRoutine, replaySteps } from '../replay.js';
import type { AgentSession } from '../session.js';
import { explorerTools } from '../tools/explorer.js';
import type { RoleOutcome, Runtime, Tool, ToolContent } from '../types.js';
import { stopOnCancellation } from './explorer.js';
import { stepWords } from './fixer.js';

const schema = (properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const string = { type: 'string' };
const response = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
const SAFE_API_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isSafeApiRead(step: RoutineStep | undefined): boolean {
  return step?.kind === 'request' && SAFE_API_READ_METHODS.has(step.method.toUpperCase());
}

/**
 * A flow to repeat: `steps` follow the routine. `reported` is what the issue
 * saw there, and `capture.before` is its screenshot file. An API exchange has no
 * file, so only `reported` holds it.
 */
export type CaptureTarget = { capture: RetestCapture; steps: RoutineStep[]; reported?: Evidence };

/**
 * Tracks whether each routine's latest replay failed. A target captured
 * already keeps the state it was captured in: a later successful replay of a
 * shared routine does not make an earlier capture valid.
 */
function recordSetup(
  tool: Tool,
  targets: CaptureTarget[],
  captured: Set<CaptureTarget>,
  setup: Map<unknown, string | undefined>,
  onReplay: (routineId: unknown) => void,
): Tool {
  return {
    ...tool,
    async run(input) {
      onReplay(input.id);
      const result = await tool.run(input);
      const failure = result.isError
        ? result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ')
        : undefined;
      setup.set(input.id, failure);
      for (const target of targets)
        if (target.capture.routineId === input.id && !captured.has(target)) target.capture.setupFailed = failure;
      return result;
    },
  };
}

/** What a model sees of a target as it was reported. */
export async function beforeParts(root: string, target: CaptureTarget): Promise<ToolContent[]> {
  return target.reported ? evidenceParts(root, target.reported) : captureParts(root, target.capture.before);
}

/** What a model sees of a target as the explorer captured it now. */
export async function afterParts(root: string, capture: RetestCapture): Promise<ToolContent[]> {
  return capture.after && capture.afterTerminal
    ? evidenceParts(root, { kind: 'image', screenshot: capture.after, terminal: capture.afterTerminal })
    : captureParts(root, capture.after);
}

export function targetLines(targets: CaptureTarget[]): string {
  return targets
    .map(
      (target, index) =>
        `${index + 1}. screen ${target.capture.screenId ?? '(unknown)'} — routine ${target.capture.routineId ?? '(none)'} — steps: ${target.steps.map(stepWords).join('; ') || '(none)'}`,
    )
    .join('\n');
}

/**
 * The explorer repeats each target's flow on the build that runs now, and
 * captures what it sees in `capture.after`. A retest uses it on a fix build, and
 * a pull request review on the base build. The caller owns the session and
 * the verdict: the explorer only captures.
 */
export async function captureTargets(
  session: AgentSession,
  runtime: Runtime,
  targets: CaptureTarget[],
  task: { system: string; prompt: string; replay: NonNullable<Parameters<typeof replayRoutine>[2]> },
): Promise<RoleOutcome> {
  const driver = session.driver!;
  const config = session.config.agents;
  const targetSchema = { target: { type: 'integer', minimum: 1, maximum: targets.length } };
  const selected = (input: Record<string, unknown>) =>
    Number.isInteger(input.target) ? targets[Number(input.target) - 1] : undefined;
  let finishTried = false;
  let budgetExhaustedOnFinish = false;
  let stopReason: RoleOutcome['stop'] | undefined;
  const maxSteps = Math.max(config.fixer.retest.maxSteps, 12 * targets.length);
  /** The targets that capture_after ran for, with a file or with nothing to save. */
  const captured = new Set<CaptureTarget>();
  /** The latest replay result per routine id: a failure message, or undefined once it succeeds. */
  const setup = new Map<unknown, string | undefined>();
  let resumePoint:
    | {
        target: CaptureTarget;
        index: number;
        controlVersion: number | undefined;
        failed: boolean;
        requiredCaptures: Array<[string, number]>;
      }
    | undefined;
  let finishSummary = '';
  const allowed = new Set([
    'look',
    'request',
    'tap',
    'type',
    'press',
    'scroll',
    'back',
    'open',
    'wait',
    'run_routine',
    'switch_window',
    'save_lesson',
  ]);
  const tools: Tool[] = explorerTools(session, { replay: task.replay })
    .filter((tool) => allowed.has(tool.name))
    .map((tool) =>
      tool.name === 'run_routine'
        ? recordSetup(tool, targets, captured, setup, (routineId) => {
            if (resumePoint && routineId === resumePoint.target.capture.routineId) resumePoint = undefined;
          })
        : tool,
    );
  tools.push(
    {
      name: 'replay_issue_steps',
      description:
        'Replay the target steps after the routine. On an API target, if a read fails while an asynchronous prerequisite is incomplete or an event moved past its window, wait or recover the missing capture with a wider read/routine and call again with resume=true to continue without resubmitting earlier writes. If the final safe read succeeds before an asynchronous task finishes, call again with resume=true to refresh it.',
      inputSchema: schema({ ...targetSchema, resume: { type: 'boolean' } }, ['target']),
      async run(input) {
        const target = selected(input);
        if (!target) return { ...response('Choose a valid target number.'), isError: true };
        const api = session.config.app.platform === 'api';
        let start = 0;
        if (input.resume === true) {
          if (!api || resumePoint?.target !== target || resumePoint.controlVersion !== driver.controlVersion)
            return {
              ...response('No current resumable API read for this target. Replay its flow first.'),
              isError: true,
            };
          const capturesRecovered =
            resumePoint.failed &&
            resumePoint.requiredCaptures.length > 0 &&
            resumePoint.requiredCaptures.every(
              ([name, priorRevision]) => session.vars.has(name) && session.vars.captureRevision(name) > priorRevision,
            ) &&
            resumePoint.index + 1 < target.steps.length;
          start = capturesRecovered ? resumePoint.index + 1 : resumePoint.index;
        }
        resumePoint = undefined;
        const result = await replaySteps(session, target.steps.slice(start), { captureDependenciesOnly: api });
        if (!result.ok) {
          const index = start + (result.failedStep ?? 0);
          const failed = target.steps[index];
          if (api && isSafeApiRead(failed)) {
            const required = captureDependencies(target.steps)[index];
            const requiredCaptures: Array<[string, number]> =
              required?.kind === 'request'
                ? Object.keys(required.capture ?? {}).map((name) => [name, session.vars.captureRevision(name)])
                : [];
            resumePoint = {
              target,
              index,
              controlVersion: driver.controlVersion,
              failed: true,
              requiredCaptures,
            };
          }
          return {
            ...response(
              `Issue steps failed at ${index}: ${result.error}${resumePoint ? '. After the prerequisite completes (or after recovering the missing capture via a wider read), use resume=true to continue without repeating earlier requests.' : ''}`,
            ),
            isError: true,
          };
        }
        await driver.settle();
        const lastIndex = target.steps.length - 1;
        const refreshIndex = api && isSafeApiRead(target.steps[lastIndex]) ? lastIndex : undefined;
        if (refreshIndex !== undefined)
          resumePoint = {
            target,
            index: refreshIndex,
            controlVersion: driver.controlVersion,
            failed: false,
            requiredCaptures: [],
          };
        const observation = await driver.observe();
        const file = await session.capture(observation, `retest-steps-${input.target}`);
        const { capture } = observation;
        const refreshHint =
          refreshIndex !== undefined
            ? ' If this response is still in progress, wait and call replay_issue_steps with resume=true to refresh the final read without repeating earlier requests.'
            : '';
        return {
          content: [
            capture.kind === 'image'
              ? { type: 'image', png: capture.png }
              : {
                  type: 'text',
                  text: session.vars.redact(
                    capture.exchange
                      ? formatHttpExchange(capture.exchange)
                      : 'No response: the last step sent no request. Send one to read the current state.',
                  ) as string,
                },
            {
              type: 'text',
              text: session.vars.redact(
                `Replayed issue steps. Elements: ${observation.elements.map((item) => `[${item.ref}] ${item.role} ${item.name}`).join('; ')}${refreshHint}`,
              ) as string,
            },
          ],
          meta: { capture: file, summary: `Replayed steps for screen ${input.target}` },
        };
      },
    },
    {
      name: 'view_before',
      description: 'View the target screenshot, or the HTTP exchange of an API, as it was reported.',
      inputSchema: schema(targetSchema, ['target']),
      async run(input) {
        const target = selected(input);
        if (!target) return { ...response('Choose a valid target number.'), isError: true };
        const content: Awaited<ReturnType<Tool['run']>>['content'] = [
          { type: 'text', text: `Screen ${input.target}: ${target.capture.screenId ?? '(unknown)'}` },
        ];
        content.push(...(await beforeParts(session.root, target)));
        return { content };
      },
    },
    {
      name: 'capture_after',
      description: 'Capture the screen after replaying the flow.',
      inputSchema: schema({ ...targetSchema, note: string, reached: { type: 'boolean' } }, [
        'target',
        'note',
        'reached',
      ]),
      async run(input) {
        const target = selected(input);
        if (!target) return { ...response('Choose a valid target number.'), isError: true };
        await driver.settle();
        const observation = await driver.observe();
        target.capture.after = await session.capture(observation, `retest-after-${input.target}`);
        target.capture.afterTerminal = session.lastTerminal;
        target.capture.note = String(input.note ?? '');
        // The capture shows the state as the routine's latest replay left it.
        target.capture.setupFailed = target.capture.routineId ? setup.get(target.capture.routineId) : undefined;
        captured.add(target);
        // An API with no answered request has no exchange, and a flow with no capture reached nothing.
        target.capture.reached = input.reached === true && target.capture.after !== undefined;
        const kind = observation.capture.kind === 'http' ? 'exchange' : 'screen';
        return {
          ...response(
            target.capture.after
              ? `Saved the after capture for target ${input.target}: ${target.capture.after}`
              : `No ${kind} to save for target ${input.target}: no request got an answer. Recorded the note, with the target not reached.`,
          ),
          meta: { capture: target.capture.after, summary: `Retest capture: ${target.capture.note}` },
        };
      },
    },
    {
      name: 'finish_retest',
      description: 'Finish after capturing every target, or immediately when the step budget is used.',
      inputSchema: schema({ summary: string }, ['summary']),
      async run(input, context) {
        const missing = targets.flatMap((target, index) => (captured.has(target) ? [] : [index + 1]));
        if (missing.length && !finishTried && !context?.budgetExhausted) {
          finishTried = true;
          return {
            ...response(`Missing captures for target numbers: ${missing.join(', ')}. Capture them, then finish again.`),
            isError: true,
          };
        }
        if (missing.length && context?.budgetExhausted) {
          budgetExhaustedOnFinish = true;
        }
        finishSummary = String(input.summary ?? '');
        const text =
          missing.length && context?.budgetExhausted
            ? `${finishSummary ? `${finishSummary}\n` : ''}Finished with saved captures; untested targets (step budget of ${maxSteps} steps reached): ${missing.join(', ')}.`
            : finishSummary;
        return { ...response(text), done: true };
      },
    },
  );
  try {
    const result = await runtime.run(
      {
        role: 'explorer',
        sessionId: session.sessionId,
        system: task.system,
        prompt: task.prompt,
        tools: tools.map((tool) => stopOnCancellation(session, tool)),
        maxSteps,
        budgetUsd: config.fixer.retest.budgetUsd,
        timeoutMs: config.explorer.timeoutMs,
      },
      session.emit,
    );
    stopReason = result.stop;
    if (!finishSummary && !targets.some((target) => captured.has(target)))
      targets[0]!.capture.note = `The explorer stopped without capture_after (${result.stop}).`;
    return result;
  } finally {
    if (!targets.some((target) => captured.has(target)) && targets[0]) {
      targets[0].capture.note ??= 'The explorer stopped without capture_after.';
      targets[0].capture.reached = false;
      try {
        targets[0].capture.after = await session.capture(await driver.observe(), 'retest-after-1');
        targets[0].capture.afterTerminal = session.lastTerminal;
      } catch {
        /* no screen */
      }
    }
    const hitStepBudget = budgetExhaustedOnFinish || stopReason === 'max-steps';
    for (const [index, target] of targets.entries()) {
      if (captured.has(target)) continue;
      if (hitStepBudget) {
        target.capture.reached = false;
        target.capture.note = `Untested: step budget (${maxSteps} steps) expired before target ${index + 1} was captured.`;
      } else if (!target.capture.after) {
        target.capture.reached = false;
        target.capture.note = 'The explorer did not reach this screen.';
      }
    }
  }
}
