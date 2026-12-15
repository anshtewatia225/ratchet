// The coding agent's tools. Each one:
//  - takes the model's arguments plus `_sb` (injected by the workflow, never shown to the model):
//    which repository, which snapshot SHA to start from, and the test command;
//  - resets the run's worktree to that SHA before doing anything (so a re-executed call after a
//    crash starts from exactly the same files and makes its change once);
//  - commits any change afterwards and returns the new SHA in its result, which the runtime
//    journals. Resume and fork restore files from these SHAs.
//  - returns problems (bad path, string not found, failing command) as data for the model.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { defineTool, type LlmToolSpec, type ToolDefinition, type ToolRunContext } from '@ratchet/core';
import { Sandbox, SandboxPathError, git, type CommandRunner } from '@ratchet/sandbox';

export interface AgentEnv {
  sandbox: Sandbox;
  runner: CommandRunner;
  /** Max characters of tool output given back to the model. Default 12 000. */
  maxOutputChars?: number;
  /** Timeout for run_tests. Default 300 s. */
  testTimeoutMs?: number;
  /** Timeout for shell. Default 120 s. */
  shellTimeoutMs?: number;
}

export const SandboxRef = z.object({
  source: z.string(),
  sha: z.string(),
  testCommand: z.string(),
});
export type SandboxRef = z.infer<typeof SandboxRef>;

export interface ToolResult {
  output: string;
  isError: boolean;
  /** Worktree snapshot after the call (unchanged for read-only tools). */
  sha: string;
}

type AgentTool = ToolDefinition<{ _sb: SandboxRef } & Record<string, unknown>, ToolResult>;

function cap(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n… [${s.length - max} characters truncated] …\n${s.slice(-half)}`;
}

const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Builds the tools for one environment, plus the JSON-schema specs the model sees. */
export function createAgentTools(env: AgentEnv): { tools: Record<string, AgentTool>; specs: LlmToolSpec[] } {
  const max = env.maxOutputChars ?? 12_000;

  /** Shared wrapper: restore the snapshot, run, snapshot again if the tool can change files. */
  function tool<S extends z.ZodRawShape>(def: {
    name: string;
    description: string;
    args: S;
    parameters: Record<string, unknown>;
    mutates: boolean;
    untrustedOutput: boolean;
    run: (a: z.infer<z.ZodObject<S>>, wt: string, sb: SandboxRef, ctx: ToolRunContext) => Promise<{ output: string; isError?: boolean }>;
  }): { def: AgentTool; spec: LlmToolSpec } {
    const spec: LlmToolSpec = { name: def.name, description: def.description, parameters: def.parameters };
    const t = defineTool({
      name: def.name,
      description: def.description,
      // Every tool is safe to re-execute: it always starts from the same snapshot.
      semantics: 'idempotent',
      untrustedOutput: def.untrustedOutput,
      schema: z.object({ ...def.args, _sb: SandboxRef }) as unknown as z.ZodType<{ _sb: SandboxRef } & Record<string, unknown>>,
      run: async (args, ctx) => {
        const sb = args._sb;
        const wt = await env.sandbox.ensureAt(ctx.runId, sb.source, sb.sha);
        let r: { output: string; isError?: boolean };
        try {
          // The executor already validated args against the schema built from def.args.
          r = await def.run(args as unknown as z.infer<z.ZodObject<S>>, wt, sb, ctx);
        } catch (e) {
          if (e instanceof SandboxPathError) r = { output: e.message, isError: true };
          else throw e;
        }
        const sha = def.mutates ? await env.sandbox.snapshot(ctx.runId, `${def.name} (step ${ctx.stepId})`) : sb.sha;
        return { output: cap(r.output, max), isError: r.isError ?? false, sha };
      },
    }) as AgentTool;
    return { def: t, spec };
  }

  const all = [
    tool({
      name: 'list_dir',
      description: 'List a directory of the repository. Directories end with "/".',
      args: { path: z.string().default('.') },
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Directory relative to the repository root. Default ".".' } } },
      mutates: false,
      untrustedOutput: true,
      run: async (a, wt) => {
        const dir = Sandbox.resolveInside(wt, a.path || '.');
        if (!existsSync(dir) || !statSync(dir).isDirectory()) return { output: `${a.path}: not a directory`, isError: true };
        const entries = readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.name !== '.git')
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort();
        const shown = entries.slice(0, 500);
        return { output: shown.join('\n') + (entries.length > 500 ? `\n… and ${entries.length - 500} more` : '') || '(empty)' };
      },
    }),
    tool({
      name: 'read_file',
      description: 'Read a file with line numbers. For long files, read a range with start_line / end_line.',
      args: { path: z.string(), start_line: z.number().int().positive().optional(), end_line: z.number().int().positive().optional() },
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start_line: { type: 'integer', description: '1-based, inclusive' },
          end_line: { type: 'integer', description: '1-based, inclusive' },
        },
        required: ['path'],
      },
      mutates: false,
      untrustedOutput: true,
      run: async (a, wt) => {
        const f = Sandbox.resolveInside(wt, a.path);
        if (!existsSync(f) || !statSync(f).isFile()) return { output: `${a.path}: no such file`, isError: true };
        const lines = readFileSync(f, 'utf8').split('\n');
        const start = Math.max(1, a.start_line ?? 1);
        const end = Math.min(lines.length, a.end_line ?? start + 399);
        const body = lines
          .slice(start - 1, end)
          .map((l, i) => `${String(start + i).padStart(5)}| ${l}`)
          .join('\n');
        const more = end < lines.length ? `\n[lines ${start}-${end} of ${lines.length}; read more with start_line=${end + 1}]` : '';
        return { output: body + more };
      },
    }),
    tool({
      name: 'search',
      description: 'Search tracked files for a regular expression (git grep -E). Returns file:line:text.',
      args: { pattern: z.string().min(1), path: z.string().optional() },
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'Limit to this file or directory' } },
        required: ['pattern'],
      },
      mutates: false,
      untrustedOutput: true,
      run: async (a, wt) => {
        if (a.path) Sandbox.resolveInside(wt, a.path);
        const r = await git(wt, ['grep', '-n', '-I', '-E', '-e', a.pattern, '--', a.path ?? '.'], { allowFail: true });
        if (r.code === 1) return { output: 'no matches' };
        if (r.code !== 0) return { output: `search failed (bad pattern?)`, isError: true };
        const lines = r.stdout.trimEnd().split('\n');
        return { output: lines.slice(0, 200).join('\n') + (lines.length > 200 ? `\n… ${lines.length - 200} more matches; narrow the search` : '') };
      },
    }),
    tool({
      name: 'edit_file',
      description: 'Replace an exact string in a file. old_str must appear exactly once; include enough surrounding lines to make it unique.',
      args: { path: z.string(), old_str: z.string().min(1), new_str: z.string() },
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, old_str: { type: 'string' }, new_str: { type: 'string' } },
        required: ['path', 'old_str', 'new_str'],
      },
      mutates: true,
      untrustedOutput: false,
      run: async (a, wt) => {
        const f = Sandbox.resolveInside(wt, a.path);
        if (!existsSync(f)) return { output: `${a.path}: no such file (use create_file for new files)`, isError: true };
        const text = readFileSync(f, 'utf8');
        const count = text.split(a.old_str).length - 1;
        if (count === 0) return { output: `old_str not found in ${a.path}. Read the file again and copy the text exactly, including whitespace.`, isError: true };
        if (count > 1) return { output: `old_str appears ${count} times in ${a.path}; include more surrounding text so it is unique.`, isError: true };
        writeFileSync(f, text.replace(a.old_str, () => a.new_str));
        return { output: `edited ${a.path}` };
      },
    }),
    tool({
      name: 'create_file',
      description: 'Create a new file. Fails if the file exists (use edit_file to change existing files).',
      args: { path: z.string(), content: z.string() },
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      mutates: true,
      untrustedOutput: false,
      run: async (a, wt) => {
        const f = Sandbox.resolveInside(wt, a.path);
        if (existsSync(f)) return { output: `${a.path} already exists; use edit_file`, isError: true };
        mkdirSync(path.dirname(f), { recursive: true });
        writeFileSync(f, a.content);
        return { output: `created ${a.path}` };
      },
    }),
    tool({
      name: 'run_tests',
      description: "Run the repository's test suite, or only the given test file or test id.",
      args: { target: z.string().optional() },
      parameters: { type: 'object', properties: { target: { type: 'string', description: 'Optional test file or test id' } } },
      mutates: true, // tests can write files
      untrustedOutput: true,
      run: async (a, wt, sb, ctx) => {
        const cmd = a.target ? `${sb.testCommand} ${shQuote(a.target)}` : sb.testCommand;
        const r = await env.runner.run(cmd, { cwd: wt, timeoutMs: env.testTimeoutMs ?? 300_000, maxOutputChars: max, signal: ctx.signal });
        const status = r.timedOut ? `timed out after ${Math.round(r.durationMs / 1000)} s` : `exit code ${r.exitCode}`;
        return { output: `${status}\n${r.output}`, isError: r.exitCode !== 0 };
      },
    }),
    tool({
      name: 'shell',
      description: 'Run a bash command in the repository root. Use for things the other tools cannot do.',
      args: { command: z.string().min(1) },
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      mutates: true,
      untrustedOutput: true,
      run: async (a, wt, _sb, ctx) => {
        const r = await env.runner.run(a.command, { cwd: wt, timeoutMs: env.shellTimeoutMs ?? 120_000, maxOutputChars: max, signal: ctx.signal });
        const status = r.timedOut ? `timed out after ${Math.round(r.durationMs / 1000)} s` : `exit code ${r.exitCode}`;
        return { output: `${status}\n${r.output}`, isError: r.exitCode !== 0 };
      },
    }),
  ];

  return {
    tools: Object.fromEntries(all.map((t) => [t.def.name, t.def])),
    specs: [...all.map((t) => t.spec), FINISH_SPEC],
  };
}

/** Not a real tool: the workflow treats a call to it as "the agent is done". */
export const FINISH_SPEC: LlmToolSpec = {
  name: 'finish',
  description: 'Call when the issue is fixed and the tests pass. Give a one-paragraph summary of the change.',
  parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
};
