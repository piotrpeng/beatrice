// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';
import { resolveComposerModelSelection, type ComposerCurrentSelection } from '../composerModelSelection';

const current: ComposerCurrentSelection = { agentKind: 'codex', model: 'codex/gpt-5.6-sol', providerId: 'xd', effort: 'high', fastMode: true };
const next = { model: 'gpt-6-astra', providerId: 'openai', effort: 'low' as const, fastMode: false };

describe('composer model selection projection', () => {
  it('switches every axis together when a cross-Harness intent takes precedence', () => {
    const intent = { target: 'claude-code' as const, model: 'claude-opus-5', providerId: null, effort: null, fastMode: false };
    expect(resolveComposerModelSelection({ current, optimistic: next, intent }).display).toEqual({ agentKind: 'claude-code', model: 'claude-opus-5', providerId: null, effort: null, fastMode: false });
  });
  it('returns to the current profile when nothing is pending', () => {
    expect(resolveComposerModelSelection({ current })).toEqual({ current, display: current, pending: false });
  });
  it('keeps remote Fast and provider in the same optimistic snapshot', () => {
    expect(resolveComposerModelSelection({ current, optimistic: next })).toEqual({ current, display: { ...next, agentKind: 'codex' }, pending: true });
  });
  it('does not invent an engine for an optimistic choice before the session identity loads', () => {
    const unknownEngine = { ...current, agentKind: null };
    expect(resolveComposerModelSelection({ current: unknownEngine, optimistic: next }).display.agentKind).toBeNull();
  });
});
