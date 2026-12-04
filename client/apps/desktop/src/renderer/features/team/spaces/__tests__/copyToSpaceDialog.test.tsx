/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ post: vi.fn() }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o ? `${k}:${Object.values(o).join('|')}` : k) }),
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('../../useTeamSpaces', () => ({
  useTeamSpaces: () => ({ spaces: [{ id: 's-here', name: 'Here' }, { id: 's-other', name: 'Other' }] }),
}));

import { CopyToSpaceDialog } from '../CopyToSpaceDialog';

afterEach(() => {
  cleanup();
  api.post.mockReset();
  toast.success.mockReset();
});

describe('CopyToSpaceDialog', () => {
  it.each([
    ['employee', '/team/v1/employees/e1/copy'],
    ['squad', '/team/v1/squads/e1/copy'],
  ] as const)('%s：只列别的空间，确认后复制到那里、提示已复制并关窗', async (kind, path) => {
    api.post.mockResolvedValue({});
    const onOpenChange = vi.fn();
    render(<CopyToSpaceDialog kind={kind} sourceId="e1" sourceName="Bot" currentSpaceId="s-here" open onOpenChange={onOpenChange} />);
    const select = screen.getByRole('combobox', { name: 'copyTo.target' });
    expect(select.textContent).toContain('Other');
    expect(select.textContent).not.toContain('Here');
    fireEvent.click(screen.getByRole('button', { name: 'copyTo.confirm' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(path, { target_space_id: 's-other' }));
    expect(toast.success).toHaveBeenCalledWith('copyTo.done:Bot|Other');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
