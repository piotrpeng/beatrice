/** Numeric x.y.z comparison. Returns negative, positive, or zero. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isVersionStrictlyGreater(candidate: string, current: string): boolean {
  const stableSemver = /^\d+\.\d+\.\d+$/;
  return stableSemver.test(candidate) && stableSemver.test(current)
    && compareSemver(candidate, current) > 0;
}
