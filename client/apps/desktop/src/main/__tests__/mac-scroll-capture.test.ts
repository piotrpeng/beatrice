import sharp from 'sharp';
import { expect, it } from 'vitest';
import { appendScrollCapture } from '../mac-scroll-capture';

const width = 64;
const page = Buffer.alloc(width * 180 * 3);
let state = 7;
for (let i = 0; i < page.length; i++) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  page[i] = state >>> 24;
}

function image(top: number, height: number) {
  return sharp(page.subarray(top * width * 3, (top + height) * width * 3), {
    raw: { width, height, channels: 3 },
  }).png().toBuffer();
}

it('joins successive overlapping regions without duplicating their shared rows', async () => {
  const joined = await appendScrollCapture(await image(0, 80), await image(38, 80));
  const result = await appendScrollCapture(joined, await image(76, 80));
  expect(await sharp(result).raw().toBuffer()).toEqual(page.subarray(0, 156 * width * 3));
});

it('rejects unrelated regions and repeated images without extending the capture', async () => {
  const first = await image(0, 80);
  await expect(appendScrollCapture(first, await image(90, 80))).rejects.toThrow('overlap');
  const flat = await sharp({ create: { width, height: 80, channels: 3, background: 'white' } })
    .png().toBuffer();
  await expect(appendScrollCapture(flat, flat)).rejects.toThrow('overlap');
});
