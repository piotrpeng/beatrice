// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PROJECT_ICONS } from '../../../../shared/projectAliases';
import { ProjectAppearanceDialog } from '../ProjectAppearance';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it.each(['', ...PROJECT_ICONS])('selects and saves the in-dialog icon "%s"', async (icon) => {
  const updateAlias = vi.fn();
  const onClose = vi.fn();
  const appearance = { aliases: new Map(), ready: true, updateAlias };
  render(<ProjectAppearanceDialog appearance={{ ...appearance, icons: icon ? new Map() : new Map([['project', 'code']]) }}
    projectKey="project" suggestedName="Example" workingDir="awb://example" onClose={onClose} />);
  const dialog = within(screen.getByRole('alertdialog'));
  expect(dialog.getAllByRole('radio')).toHaveLength(7);
  const option = dialog.getByRole('radio', { name: 'ccAgent.sidebar.projectAppearance.' + (icon ? 'icons.' + icon : 'defaultIcon') });
  fireEvent.click(option);
  expect((option as HTMLInputElement).checked).toBe(true);
  fireEvent.click(dialog.getByRole('button', { name: 'settings.userProfile.edit.save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(updateAlias).toHaveBeenCalledWith('project', '', icon || null);
});
