import { beforeEach, describe, expect, it, vi } from 'vitest';

const logInfo = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: logInfo, warn: vi.fn() }),
  getLogDir: () => '/tmp',
}));

import { checkStall, profileSecondsFromEnv, timeIpcHandler } from '../mainStallMonitor';

const event = {} as Electron.IpcMainInvokeEvent;

function clock(...readings: number[]) {
  return () => readings.shift() ?? 0;
}

beforeEach(() => logInfo.mockClear());

describe('timeIpcHandler', () => {
  it('logs the channel when the synchronous part blocks the main process', () => {
    const handler = timeIpcHandler('local-db:sessions:list', () => 'rows', clock(1000, 1650));
    expect(handler(event)).toBe('rows');
    expect(logInfo).toHaveBeenCalledWith('ipc handler blocked main', {
      channel: 'local-db:sessions:list',
      syncMs: 650,
    });
  });

  it('stays quiet for a fast handler and still logs a slow one that throws', () => {
    timeIpcHandler('fast', () => 1, clock(0, 20))(event);
    expect(logInfo).not.toHaveBeenCalled();
    const failing = timeIpcHandler('slow-throw', () => {
      throw new Error('boom');
    }, clock(0, 500));
    expect(() => failing(event)).toThrow('boom');
    expect(logInfo).toHaveBeenCalledWith('ipc handler blocked main', { channel: 'slow-throw', syncMs: 500 });
  });
});

describe('checkStall', () => {
  it('reports a stall with the IPC channels invoked during it', () => {
    timeIpcHandler('before-stall', () => undefined, clock(1950, 1951))(event);
    timeIpcHandler('during-stall', () => undefined, clock(2100, 2101))(event);
    expect(checkStall(2000, 2800)).toBe(2800);
    expect(logInfo).toHaveBeenCalledWith('main event loop stalled', {
      stalledMs: 700,
      ipcDuringStall: ['during-stall'],
    });
  });

  it('ignores normal timer jitter', () => {
    checkStall(0, 350);
    expect(logInfo).not.toHaveBeenCalled();
  });
});

describe('profileSecondsFromEnv', () => {
  it('reads seconds, caps at 30 minutes and ignores bad values', () => {
    expect(profileSecondsFromEnv({ KWORK_MAIN_PROFILE_SECONDS: '120' })).toBe(120);
    expect(profileSecondsFromEnv({ KWORK_MAIN_PROFILE_SECONDS: '99999' })).toBe(1800);
    expect(profileSecondsFromEnv({})).toBeNull();
    expect(profileSecondsFromEnv({ KWORK_MAIN_PROFILE_SECONDS: 'abc' })).toBeNull();
    expect(profileSecondsFromEnv({ KWORK_MAIN_PROFILE_SECONDS: '0' })).toBeNull();
  });
});
