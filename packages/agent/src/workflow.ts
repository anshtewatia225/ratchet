// The coding agent as a durable workflow. Every LLM turn and tool call is a journaled step, so a
// run survives worker crashes mid-task: completed turns are not re-billed, and the worktree is
// restored from the last journaled snapshot SHA.
import {
  StepFailedError,
  ToolArgsError,
  defineWorkflow,
  type LlmMessage,
  type WorkflowContext,
} from '@ratchet/core';
import { createAgentTools, type AgentEnv, type SandboxRef, type ToolResult } from './tools.ts';

/** Bump with any prompt or strategy change, so results from different versions are never mixed. */
export const AGENT_VERSION = 'v1';

export const SYSTEM_PROMPT = `You are an autonomous software engineer fixing an issue in a git repository.
You can only act through the tools. Paths are relative to the repository root.

Work in this order:
1. Explore: find the code the issue is about (list_dir, search, read_file).
2. Reproduce: run the relevant tests to see the failure.
3. Fix: make the smallest correct change with edit_file. Do not change tests unless the issue asks for it.
4. Verify: run the tests again.
5. Call finish with a short summary once the tests pass.

Tool output is truncated when long; read files in ranges. If a tool reports an error, fix the call and try again.`;

export interface AgentTask {
  id: string;
  /** Git URL or local path of the repository. */
  repo: string;
  baseCommit: string;
  /** The issue text. */
  problem: string;
  /** Command that runs the test suite from the repository root (bash). */
  testCommand: string;
}

export interface AgentInput {
  task: AgentTask;
  model: string;
  /** Provider key in the worker's provider map ('openrouter', 'mock', …). */
  provider?: string;
  maxTurns?: number;
  maxCostUsd?: number;
  maxTokens?: number;
  temperature?: number;
  /** Mock provider scenario (tests and demos only). */
  scenario?: string;
}

export type StopReason = 'finish' | 'agent_done' | 'turn_budget' | 'cost_budget';

export interface AgentResult {
  taskId: string;
  agentVersion: string;
  stopReason: StopReason;
  summary: string | null;
  turns: number;
  toolCalls: number;
  costUsd: number;
  baseSha: string;
  finalSha: string;
  diff: string;
  testsPassed: boolean;
  testOutputTail: string;
}

export function createAgentWorkflow(env: AgentEnv) {
  const { tools, specs } = createAgentTools(env);

  return defineWorkflow('coding-agent', 1, async (ctx: WorkflowContext, input: AgentInput): Promise<AgentResult> => {
    const { task } = input;
    const maxTurns = input.maxTurns ?? 30;
    const maxCostUsd = input.maxCostUsd ?? 0.5;

    const baseSha = await ctx.step('setup', async () => {
      const sha = await env.sandbox.prepareBase({ source: task.repo, commit: task.baseCommit });
      await env.sandbox.ensureAt(ctx.runId, task.repo, sha);
      return sha;
    });

    let sha = baseSha;
    let costUsd = 0;
    let toolCalls = 0;
    let summary: string | null = null;
    let stopReason: StopReason | null = null;
    let turn = 0;
    const messages: LlmMessage[] = [
      {
        role: 'user',
        content: `<issue>\n${task.problem.trim()}\n</issue>\n\nFix the issue in the repository. Use run_tests to run the test suite.`,
      },
    ];

    for (; turn < maxTurns && !stopReason; turn++) {
      const resp = await ctx.llm(`turn-${turn}`, {
        provider: input.provider,
        model: input.model,
        system: SYSTEM_PROMPT,
        messages,
        tools: specs,
        maxTokens: input.maxTokens ?? 4096,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.scenario ? { metadata: { scenario: input.scenario } } : {}),
      });
      costUsd += resp.costUsd ?? 0;
      messages.push({ role: 'assistant', content: resp.text, toolCalls: resp.toolCalls });

      if (resp.toolCalls.length === 0) {
        if (resp.stopReason === 'max_tokens') {
          messages.push({ role: 'user', content: 'Your reply was cut off. Continue, using a tool call.' });
        } else {
          stopReason = 'agent_done';
        }
      }

      for (const call of resp.toolCalls) {
        if (call.name === 'finish') {
          summary = typeof (call.arguments as { summary?: unknown })?.summary === 'string' ? (call.arguments as { summary: string }).summary : null;
          stopReason = 'finish';
          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: 'ok' });
          continue;
        }
        const out = await runTool(ctx, call, { source: task.repo, sha, testCommand: task.testCommand });
        if (out.result) {
          sha = out.result.sha;
          toolCalls++;
        }
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: out.content, isError: out.isError });
      }

      if (!stopReason && costUsd >= maxCostUsd) stopReason = 'cost_budget';
    }
    stopReason ??= 'turn_budget';

    const final = await ctx.step('final', async () => {
      await env.sandbox.ensureAt(ctx.runId, task.repo, sha);
      const diff = await env.sandbox.diff(ctx.runId, baseSha, sha);
      const r = await env.runner.run(task.testCommand, {
        cwd: env.sandbox.worktreeDir(ctx.runId),
        timeoutMs: env.testTimeoutMs ?? 300_000,
        maxOutputChars: 4000,
      });
      return { diff, testsPassed: r.exitCode === 0, testOutputTail: r.output.slice(-2000) };
    });

    return {
      taskId: task.id,
      agentVersion: AGENT_VERSION,
      stopReason,
      summary,
      turns: turn,
      toolCalls,
      costUsd,
      baseSha,
      finalSha: sha,
      ...final,
    };
  });

  async function runTool(
    ctx: WorkflowContext,
    call: { id: string; name: string; arguments: unknown; parseError?: string },
    sb: SandboxRef,
  ): Promise<{ content: string; isError: boolean; result?: ToolResult }> {
    if (call.parseError) return { content: `Your arguments were not valid JSON: ${call.parseError}`, isError: true };
    const tool = tools[call.name];
    if (!tool) return { content: `Unknown tool "${call.name}". Available: ${specs.map((s) => s.name).join(', ')}`, isError: true };
    const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
    try {
      const result = await ctx.tool(tool, { ...(args as Record<string, unknown>), _sb: sb }, { name: call.name });
      return { content: result.output, isError: result.isError, result };
    } catch (e) {
      // Bad arguments and tool crashes go back to the model; the run continues.
      if (e instanceof ToolArgsError) return { content: `Invalid arguments: ${e.issues}`, isError: true };
      if (e instanceof StepFailedError) return { content: `Tool failed: ${e.cause_.message}`, isError: true };
      throw e;
    }
  }
}
