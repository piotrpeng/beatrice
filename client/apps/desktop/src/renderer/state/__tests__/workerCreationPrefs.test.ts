// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readLocalWorkerCreationSelection, readWorkerCreationPrefs, workerSelectionScope, writeWorkerCreationPrefs } from '../workerCreationPrefs';

const selection = { agent: 'codex' as const, model: 'gpt-5.5', providerId: 'xd', agentDeviceId: null, effort: 'high', fast: false };
describe('Worker creation selection owner and host isolation', () => {
  beforeEach(() => { localStorage.clear(); setDataOwnerGeneration(null, 0); });
  it('does not re-label legacy or another owner selection as the current owner', () => {
    localStorage.setItem('workerCreationPrefs', JSON.stringify({ lastSelection: selection }));
    expect(readLocalWorkerCreationSelection('new-owner')).toBeNull();
    writeWorkerCreationPrefs({ ...readWorkerCreationPrefs(), modelSelectionByHost: { [workerSelectionScope('owner-a', undefined)]: selection } });
    expect(readLocalWorkerCreationSelection('owner-a')).toEqual(selection);
    expect(readLocalWorkerCreationSelection('owner-b')).toBeNull();
  });
  it('keeps controlled-device submissions out of the local route', () => {
    const remote = { ...selection, model: 'remote-model', agentDeviceId: 'remote-device' };
    writeWorkerCreationPrefs({ ...readWorkerCreationPrefs(), modelSelectionByHost: {
      [workerSelectionScope('owner', undefined)]: selection,
      [workerSelectionScope('owner', 'remote-device')]: remote,
    } });
    expect(readLocalWorkerCreationSelection('owner')).toEqual(selection);
  });
});
