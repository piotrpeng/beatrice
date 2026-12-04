// @vitest-environment jsdom
import { matchRoutes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { teamRoute } from '../routes';

describe('team routes', () => {
  it('an unknown page under a space falls back instead of crashing the whole window', () => {
    const leaf = matchRoutes([teamRoute], '/team/s1/no-such-page')?.at(-1)?.route;
    expect(leaf?.path).toBe('*');
    expect(matchRoutes([teamRoute], '/team/s1/goals')?.at(-1)?.route.path).toBe('goals');
  });
});
