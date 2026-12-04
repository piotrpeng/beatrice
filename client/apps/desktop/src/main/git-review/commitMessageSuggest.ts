/**
 * Commit message suggestion for the review panel.
 *
 * Runs only when the user presses the button — code diffs are never sent to a
 * model on their own. The diff is read here in main (not handed over by the
 * renderer) so it always passes through sensitive-path omission, secret
 * redaction and the size cap before it leaves the process.
 *
 * Routing follows the session: AWB sessions call the Server's one-shot RPC
 * (the desktop holds no model credentials there), everything else uses the
 * session's own provider through the shared one-shot path.
 */

import type { AgentKind } from '@cindy/maker-core';

import { redactSecrets } from '../git-snapshot/secretRedactor.js';
import type { generateOneShotText } from '../maker-host/title-one-shot.js';
import { detectSensitivePath } from '../security/sensitivePath.js';
import { parseGitDiffs } from './diffParser.js';
import { runGit } from './gitRunner.js';
import type { ReviewScope } from './types.js';

/** Diff budget for the prompt. A commit message needs the shape, not every line. */
const MAX_DIFF_CHARS = 6_000;
const MAX_STAT_CHARS = 2_000;
const MAX_TOKENS = 400;
/** Subject + a short body; anything longer is the model ignoring instructions. */
const MAX_MESSAGE_CHARS = 1_000;
const DIFF_READ_MAX_STDOUT_BYTES = 8 * 1024 * 1024;

export interface CommitMessageSuggestDeps {
  oneShotLocal: typeof generateOneShotText;
  oneShotAwb: (request: {
    prompt: string;
    maxTokens?: number;
    agentKind: AgentKind;
  }) => Promise<string | null>;
}

// Both channels load on demand: this module is imported by the review IPC
// surface, which must not drag the provider service / DB client in at load.
async function defaultAwbOneShot(request: {
  prompt: string;
  maxTokens?: number;
  agentKind: AgentKind;
}) {
  const { awbModelOneShot } = await import('../awb/modelOneShot.js');
  return awbModelOneShot(request);
}

const defaultLocalOneShot: typeof generateOneShotText = async (args) => {
  const [{ oneShotSessionDeps }, { generateOneShotText: run }] = await Promise.all([
    import('../maker-host/one-shot-session-deps.js'),
    import('../maker-host/title-one-shot.js'),
  ]);
  return run(args, oneShotSessionDeps());
};

function defaultDeps(): CommitMessageSuggestDeps {
  return { oneShotLocal: defaultLocalOneShot, oneShotAwb: defaultAwbOneShot };
}

async function readDiffText(
  repoRoot: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await runGit(['diff', '--no-ext-diff', '--no-textconv', ...args], {
    cwd: repoRoot,
    maxStdoutBytes: DIFF_READ_MAX_STDOUT_BYTES,
  });
  return stdout;
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}\n...[truncated]` : trimmed;
}

function isSensitiveCommitPath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  return detectSensitivePath(filePath) !== null;
}

/**
 * Drop file bodies for credential-bearing paths (.ssh, .env, keys, …) before
 * the prompt is built. Path names stay as a placeholder so the model can say
 * a secret file changed without seeing its contents. redactSecrets still runs
 * on the result.
 */
export function omitSensitiveCommitDiff(diffText: string): string {
  if (!diffText.includes('diff --git ')) return diffText;
  const files = parseGitDiffs(diffText, { source: 'unstaged' });
  if (files.length === 0) return diffText;
  return files.map((file) => {
    if (!isSensitiveCommitPath(file.path) && !isSensitiveCommitPath(file.oldPath)) {
      return file.rawPatch;
    }
    const from = file.oldPath ?? file.path;
    const to = file.path;
    return `diff --git a/${from} b/${to}\n[omitted: sensitive path]`;
  }).join('\n');
}

export interface CommitMessageContext {
  stat: string;
  diff: string;
}

/** Redacted, size-capped diff context. Empty stat means nothing to describe. */
export async function readCommitMessageContext(
  repoRoot: string,
  includeUnstaged: boolean,
): Promise<CommitMessageContext> {
  const scopes = includeUnstaged ? [['--cached'], []] : [['--cached']];
  const stats: string[] = [];
  const diffs: string[] = [];
  for (const scope of scopes) {
    stats.push(await readDiffText(repoRoot, [...scope, '--stat']));
    diffs.push(await readDiffText(repoRoot, scope));
  }
  return {
    stat: clip(redactSecrets(stats.join('\n')), MAX_STAT_CHARS),
    diff: clip(redactSecrets(omitSensitiveCommitDiff(diffs.join('\n'))), MAX_DIFF_CHARS),
  };
}

/**
 * The language tag comes from the client UI, so the message matches what the
 * user reads; the model is told to keep code identifiers as-is either way.
 */
export function buildCommitMessagePrompt(
  context: CommitMessageContext,
  language: string,
): string {
  return [
    'Write a git commit message for the following change.',
    `Write the message in this language: ${language}.`,
    'Rules: first line is a conventional-commit subject (type(scope): summary),',
    'at most 72 characters, no trailing period, no quotes, no Markdown fence.',
    'Add a short body only when the subject cannot carry the reason; separate it',
    'with one blank line and use "- " bullets. Keep identifiers, paths and API',
    'names in their original form. Output the message only, nothing else.',
    '',
    '[changed files]',
    context.stat || '(none)',
    '',
    '[diff]',
    context.diff || '(none)',
  ].join('\n');
}

/** Strips a fenced block or a leading "commit message:" style preamble. */
export function sanitizeCommitMessage(raw: string): string {
  let text = (raw ?? '').trim();
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = fence[1].trim();
  text = text.replace(/^(?:commit message|提交信息|コミットメッセージ|커밋 메시지)\s*[:：]\s*/i, '');
  const lines = text.split(/\r?\n/);
  if (lines.length > 0) lines[0] = lines[0].replace(/^["'`「]+|["'`」]+$/g, '').trim();
  return lines.join('\n').trim().slice(0, MAX_MESSAGE_CHARS);
}

export interface SuggestCommitMessageArgs {
  sessionId: string;
  scope: ReviewScope;
  agentKind: AgentKind;
  includeUnstaged: boolean;
  language: string;
  signal?: AbortSignal;
}

/**
 * Returns the suggested message, or null when there is nothing to describe or
 * the model is unavailable. Callers surface null as a soft failure — the commit
 * box keeps whatever the user already typed.
 */
export async function suggestCommitMessage(
  args: SuggestCommitMessageArgs,
  deps: CommitMessageSuggestDeps = defaultDeps(),
): Promise<string | null> {
  const repoRoot = args.scope.repoRoot;
  if (!repoRoot) return null;
  const context = await readCommitMessageContext(repoRoot, args.includeUnstaged);
  if (!context.stat && !context.diff) return null;

  const prompt = buildCommitMessagePrompt(context, args.language);
  const raw =
    args.scope.remoteKind === 'awb'
      ? await deps.oneShotAwb({ prompt, maxTokens: MAX_TOKENS, agentKind: args.agentKind })
      : await deps.oneShotLocal({
          sessionId: args.sessionId,
          agentKind: args.agentKind,
          prompt,
          maxTokens: MAX_TOKENS,
          signal: args.signal,
        });
  if (!raw) return null;
  return sanitizeCommitMessage(raw) || null;
}
