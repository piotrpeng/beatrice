import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('collaboration Worker visibility', () => {
  it('keeps the Collab MCP visible in AWB product mode', () => {
    const source = read('main/maker-host/plugins/builtin-plugins.ts');
    const hiddenBlock = source.match(/AWB_HIDDEN_PLUGIN_IDS[^]*?new Set\(\[(.*?)\]\)/s)?.[1] ?? '';
    expect(hiddenBlock).not.toContain("'collab'");
    expect(source).toContain("id: 'collab'");
  });

  it('shows the collaboration control in both draft and session composers', () => {
    expect(read('renderer/features/cc-agent/NewMakerDraftRoute.tsx')).toContain('collaboration={{');
    expect(read('renderer/features/cc-agent/CCAgentSessionView.tsx')).toContain('collaboration={');
  });

  it('keeps Worker actions visible in the collaboration panel', () => {
    const panel = read('renderer/features/cc-agent/OrcaWorkerPanel.tsx');
    expect(panel).toContain('onOpenCreate');
    expect(panel).toContain('onArchiveWorker');
    expect(panel).toContain("navigate('/settings?section=collaboration')");
    expect(panel).toContain('EditWorkerPopover');
    expect(panel).toContain('WorkerQueuePopover');
  });

  it('keeps Worker identity and model switching controls wired', () => {
    expect(read('renderer/features/cc-agent/OrcaWorkerPanel.tsx')).toContain('updateWorkerIdentity');
    expect(read('renderer/components/new-chat/ChatInput.tsx')).toContain("sessionOrcaRole === 'worker'");
    expect(read('main/maker-ipc/sessionAgentSwitchHandler.ts')).toContain('Orca Lead / Worker');
  });
});
