// @vitest-environment jsdom
// Modified by the Kwork project.

import { afterEach, describe, expect, it } from 'vitest';

import { migrateLegacyAwbRendererPreferences } from '@/lib/legacyAwbPreferences';
import { getUserPrompt, setUserPromptOwner } from '@/lib/userPromptStore';

afterEach(() => {
  localStorage.clear();
  setUserPromptOwner(null);
});

describe('userPromptStore legacy migration', () => {
  it('imports the legacy prompt into the first owner namespace', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');

    setUserPromptOwner('owner-a');

    expect(getUserPrompt()).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value')).toBeNull();
  });

  it('does not overwrite an existing owner prompt', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    localStorage.setItem('userPrompt.value.owner-a', 'owner prompt');

    setUserPromptOwner('owner-a');

    expect(getUserPrompt()).toBe('owner prompt');
    expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
  });
});

it('brings back owner-scoped preferences without replacing post-upgrade values', () => {
  localStorage.setItem('userPrompt.value.local-v1', 'old prompt');
  localStorage.setItem('xdt:modelFavorites:v1:local-v1', 'old favorites');
  localStorage.setItem('xdt:modelFavorites:v1:awb-new', 'new favorites');
  localStorage.setItem('cc-agent.sidebar.collapsedProjects.owner.local-v1', 'old order');
  migrateLegacyAwbRendererPreferences('awb-new');
  setUserPromptOwner('awb-new');
  expect(getUserPrompt()).toBe('old prompt');
  expect(localStorage.getItem('userPrompt.value.local-v1')).toBe('old prompt');
  expect(localStorage.getItem('xdt:modelFavorites:v1:awb-new')).toBe('new favorites');
  expect(localStorage.getItem('cc-agent.sidebar.collapsedProjects.owner.awb-new')).toBe('old order');
});
