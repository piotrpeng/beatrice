import sharp from 'sharp';

const MAX_PIXELS = 24_000_000;

/** Remove a shared strip before appending a screenshot captured after scrolling down. */
export async function appendScrollCapture(previous: Buffer, next: Buffer): Promise<Buffer> {
  if (previous.equals(next)) throw new Error('No unique overlap between screenshots');
  const [a, b] = await Promise.all([previous, next].map((image) =>
    sharp(image, { limitInputPixels: MAX_PIXELS }).removeAlpha().toColourspace('srgb')
      .raw().toBuffer({ resolveWithObject: true }),
  ));
  const { width, height } = b.info;
  if (a.info.width !== width || height > a.info.height || width < 32 || height < 64) {
    throw new Error('Capture the same screen region after scrolling');
  }

  let best = { rows: 0, error: Infinity };
  let second = Infinity;
  const minOverlap = Math.max(32, Math.ceil(height / 5));
  for (let rows = minOverlap; rows < height; rows++) {
    let error = 0;
    for (let y = 1; y <= 12; y++) {
      const row = Math.floor(y * rows / 13);
      const offsetA = (a.info.height - rows + row) * width * 3;
      const offsetB = row * width * 3;
      for (let x = 1; x <= 16; x++) {
        const col = Math.floor(x * width / 17) * 3;
        for (let channel = 0; channel < 3; channel++) {
          error += Math.abs(a.data[offsetA + col + channel] - b.data[offsetB + col + channel]);
        }
      }
    }
    if (error < best.error) {
      second = best.error;
      best = { rows, error };
    } else {
      second = Math.min(second, error);
    }
  }

  if (!best.rows || best.error / (12 * 16 * 3) > 2 || second - best.error < 192) {
    throw new Error('No unique overlap between screenshots');
  }
  const joinedHeight = a.info.height + height - best.rows;
  if (width * joinedHeight > MAX_PIXELS) throw new Error('Long screenshot exceeds the size limit');

  return sharp(Buffer.concat([a.data, b.data.subarray(best.rows * width * 3)]), {
    raw: { width, height: joinedHeight, channels: 3 },
  }).png().toBuffer();
}
