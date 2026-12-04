// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const toastInfo = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: { info: (...args: unknown[]) => toastInfo(...args), error: vi.fn() },
}));

import { OpenInSystemActions } from '../OpenInSystemActions';

const openPath = vi.fn(async () => ({ success: true }));
const showItemInFolder = vi.fn(async () => ({ success: true }));

beforeEach(() => {
  openPath.mockClear();
  showItemInFolder.mockClear();
  toastInfo.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { openPath, showItemInFolder };
});

afterEach(cleanup);

function clickOpenFile(absPath: string) {
  const { getAllByRole } = render(<OpenInSystemActions absPath={absPath} folderPath="C:\\cache" />);
  fireEvent.click(getAllByRole('button')[0]);
}

describe('OpenInSystemActions 危险文件', () => {
  it('脚本 / 安装包只在文件夹中定位，不交给系统打开', async () => {
    clickOpenFile('C:\\cache\\acc-run.bat');
    await waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith({ filePath: 'C:\\cache\\acc-run.bat' }));
    expect(openPath).not.toHaveBeenCalled();
    expect(toastInfo).toHaveBeenCalledWith('chat.remoteFile.dangerousRevealOnly');
  });

  it('普通文件照旧交给系统打开', async () => {
    clickOpenFile('C:\\cache\\report.pdf');
    await waitFor(() => expect(openPath).toHaveBeenCalledWith('C:\\cache\\report.pdf'));
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});
