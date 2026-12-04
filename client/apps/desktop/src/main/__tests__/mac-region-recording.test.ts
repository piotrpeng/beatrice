import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('../appSessionState', () => ({}));

import { clipRecordingRegion } from '../mac-region-recording';

const display = { x: -1600, y: -80, width: 1600, height: 900 };
const window = { x: -1600, y: -52, width: 1600, height: 872 };

it('uses the selection window origin on a stacked external display', () => {
  expect(clipRecordingRegion({ x: 180, y: 35, width: 360, height: 240 }, window, display))
    .toEqual({ x: -1420, y: -17, width: 360, height: 240 });
});

it('clips a drag past the window edge and rejects tiny or invalid regions', () => {
  expect(clipRecordingRegion({ x: -18, y: 800, width: 90, height: 200 }, window, display))
    .toEqual({ x: -1600, y: 748, width: 72, height: 72 });
  expect(clipRecordingRegion({ x: 0, y: 0, width: 8, height: 100 }, window, display)).toBeNull();
  expect(clipRecordingRegion({ x: NaN, y: 0, width: 90, height: 100 }, window, display)).toBeNull();
});
