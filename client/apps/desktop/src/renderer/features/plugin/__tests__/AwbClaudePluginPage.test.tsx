// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AwbClaudePluginPage } from '../AwbClaudePluginPage';
import { toast } from '@/lib/toast';

// 断言按 i18n key 走（不锁死具体译文）；插值变量按 `key::name=value` 附在后面，
// 让需要区分参数的断言（如「复制 2 个」）仍能定位。
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && typeof vars === 'object'
        ? `${key}::${Object.entries(vars).map(([k, v]) => `${k}=${String(v)}`).join(',')}`
        : key,
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const listPlugins = vi.fn();
const addPackage = vi.fn();
const importPlugin = vi.fn();

beforeAll(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI = {
    awb: {
      listPlugins,
      addPackage,
      listLocalPackages: vi.fn(async () => []),
      importPlugin,
      uninstallPlugin: vi.fn(),
      setPluginEnabled: vi.fn(),
    },
  };
});

afterEach(() => {
  listPlugins.mockReset();
  addPackage.mockReset();
  importPlugin.mockReset();
});

describe('AwbClaudePluginPage', () => {
  it('两个引擎的插件各查各的，靠 Tab 切换查看，不合并成一份列表', async () => {
    listPlugins.mockImplementation(async (agent: 'claude-code' | 'codex') => ({
      plugins:
        agent === 'codex'
          ? [{ name: 'codex-only-plugin', enabled: true }]
          : [{ name: 'claude-only-plugin', enabled: true }],
      commands: [],
    }));

    render(<AwbClaudePluginPage />);

    await waitFor(() => {
      expect(listPlugins).toHaveBeenCalledWith('claude-code');
      expect(listPlugins).toHaveBeenCalledWith('codex');
    });

    expect(screen.getByRole('tab', { name: 'Claude Code' })).toBeTruthy();
    const codexTab = screen.getByRole('tab', { name: 'Codex' });

    // 默认停在 Claude Code 这个 tab：只看得到 Claude 的插件，看不到 Codex 的。
    await waitFor(() => {
      expect(screen.getByText('claude-only-plugin')).toBeTruthy();
    });
    expect(screen.queryByText('codex-only-plugin')).toBeNull();

    // 切到 Codex tab：反过来，只看得到 Codex 的插件。
    fireEvent.click(codexTab);
    await waitFor(() => {
      expect(screen.getByText('codex-only-plugin')).toBeTruthy();
    });
    expect(screen.queryByText('claude-only-plugin')).toBeNull();
  });

  it('codex 的开关按服务端是否当场生效给不同提示，别把「下次生效」说成「已生效」', async () => {
    // 开关在详情页里：卡片 → 详情 → 那个按钮（Switch 本身 aria-hidden + 不接事件，
    // 点的是包着它的 button，靠 aria-label 选）。
    listPlugins.mockImplementation(async () => ({
      plugins: [{ name: 'pony', enabled: false }],
      commands: [],
    }));
    const setPluginEnabled = (
      (globalThis as unknown as { window: { electronAPI: { awb: Record<string, unknown> } } }).window
        .electronAPI.awb as { setPluginEnabled: ReturnType<typeof vi.fn> }
    ).setPluginEnabled;

    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
    await waitFor(() => expect(screen.getByLabelText(/awbPlugin\.viewDetail/)).toBeTruthy());
    fireEvent.click(screen.getByLabelText(/awbPlugin\.viewDetail/));

    // daemon 没在跑：开关照样落库，但不能说成已经生效。
    setPluginEnabled.mockResolvedValue({ name: 'pony', enabled: true, appliedLive: false });
    fireEvent.click(screen.getByLabelText(/awbPlugin\.enableAria/));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^awbPlugin\.enabledNextChat/));
    });

    (toast.success as unknown as ReturnType<typeof vi.fn>).mockClear();
    // daemon 活着：服务端已经推过去了，当场生效。
    setPluginEnabled.mockResolvedValue({ name: 'pony', enabled: true, appliedLive: true });
    fireEvent.click(screen.getByLabelText(/awbPlugin\.enableAria/));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^awbPlugin\.enabledToast/));
    });
  });

  it('「添加插件」按当前引擎从 URL 导入；同名时问一句，点覆盖才带 overwrite 重发', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    addPackage
      .mockResolvedValueOnce({ conflict: true, name: 'fmt' })
      .mockResolvedValueOnce({ conflict: false, name: 'fmt' });

    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.addPlugin' }));
    expect(screen.queryByText('addPackage.methodManual')).toBeNull(); // 插件没有手动创建
    fireEvent.click(screen.getByText('addPackage.methodUrl'));
    fireEvent.change(screen.getByLabelText('addPackage.fieldUrl'), { target: { value: ' https://github.com/a/b ' } });
    fireEvent.click(screen.getByRole('button', { name: 'addPackage.submitImport' }));

    await waitFor(() => expect(screen.getByText(/^addPackage\.conflictOne/)).toBeTruthy());
    expect(addPackage).toHaveBeenLastCalledWith({
      source: 'url', url: 'https://github.com/a/b', kind: 'plugin', agent: 'codex', overwrite: false,
    });
    fireEvent.click(screen.getByRole('button', { name: 'addPackage.overwrite' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^addPackage\.installed/)));
    expect(addPackage).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'codex', overwrite: true }));
  });

  it('「从本地导入」沿用原来的选文件夹 / 压缩包流程', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    importPlugin.mockResolvedValue({ canceled: true });
    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.addPlugin' }));
    fireEvent.click(screen.getByText('addPackage.methodLocal'));
    fireEvent.click(screen.getByRole('button', { name: 'addPackage.pickZip' }));
    await waitFor(() => expect(importPlugin).toHaveBeenCalledWith({ agent: 'claude-code', mode: 'file' }));
  });

  it('从 URL 导入的插件详情里有「从来源更新」：覆盖重装，原来停用的再停回去', async () => {
    listPlugins.mockResolvedValue({
      plugins: [{ name: 'fmt', enabled: false, sourceUrl: 'https://github.com/a/b/tree/main/fmt' }, { name: 'plain' }],
      commands: [],
    });
    addPackage.mockResolvedValue({ conflict: false, name: 'fmt' });
    const setPluginEnabled = (
      (globalThis as unknown as { window: { electronAPI: { awb: Record<string, unknown> } } }).window
        .electronAPI.awb as { setPluginEnabled: ReturnType<typeof vi.fn> }
    ).setPluginEnabled;
    setPluginEnabled.mockClear();

    render(<AwbClaudePluginPage />);
    // plain 没有 sourceUrl：进它的详情时不该出现「从来源更新」
    // 列表顺序是 fmt、plain：[0] 有 sourceUrl，[1] 没有
    await waitFor(() => expect(screen.getAllByLabelText(/^awbPlugin\.viewDetail/).length).toBe(2));
    fireEvent.click(screen.getAllByLabelText(/^awbPlugin\.viewDetail/)[1]);
    expect(screen.queryByRole('button', { name: 'awbPlugin.refreshFromSource' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /awbPlugin\.backToList/ }));
    await waitFor(() => expect(screen.getAllByLabelText(/^awbPlugin\.viewDetail/).length).toBe(2));
    fireEvent.click(screen.getAllByLabelText(/^awbPlugin\.viewDetail/)[0]);
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.refreshFromSource' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^awbPlugin\.refreshed/)));
    expect(addPackage).toHaveBeenCalledWith({
      kind: 'plugin', agent: 'claude-code', source: 'url', url: 'https://github.com/a/b/tree/main/fmt', overwrite: true,
    });
    expect(setPluginEnabled).toHaveBeenCalledWith('fmt', false, 'claude-code', undefined);
  });

  it('「从本机复制」能多选；同名的汇总后选「全部跳过」只装不同名的，选「全部覆盖」带 overwrite 再装', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    const awb = (globalThis as unknown as { window: { electronAPI: { awb: Record<string, ReturnType<typeof vi.fn>> } } })
      .window.electronAPI.awb;
    awb.listLocalPackages.mockResolvedValue([
      { name: 'a', description: '', path: '/p/a', source: 'm' },
      { name: 'b', description: '', path: '/p/b', source: 'm' },
      { name: 'c', description: '', path: '/p/c', source: 'm' },
    ]);
    addPackage.mockImplementation(async (p: { path: string; overwrite: boolean }) =>
      p.path === '/p/a' && !p.overwrite ? { conflict: true, name: 'a' } : { conflict: false, name: p.path.slice(3) });

    render(<AwbClaudePluginPage />);
    const pick = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.addPlugin' }));
      fireEvent.click(screen.getByText('addPackage.methodMachine'));
      // 列表里第一个是「全选」，之后按顺序是 a/b/c 三个条目
      await waitFor(() => expect(screen.getAllByRole('checkbox').length).toBe(4));
      fireEvent.click(screen.getAllByRole('checkbox')[1]);
      fireEvent.click(screen.getAllByRole('checkbox')[2]);
      fireEvent.click(screen.getByRole('button', { name: /addPackage\.submitCopyCount/ }));
      await waitFor(() => expect(screen.getByText(/addPackage\.conflictMany/)).toBeTruthy());
    };

    await pick();
    fireEvent.click(screen.getByRole('button', { name: 'addPackage.skipAll' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('addPackage.copied')));
    expect(addPackage.mock.calls.map(([p]) => [p.path, p.overwrite])).toEqual([['/p/a', false], ['/p/b', false]]);

    addPackage.mockClear();
    await pick();
    fireEvent.click(screen.getByRole('button', { name: 'addPackage.overwriteAll' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^addPackage\.copied/)));
    expect(addPackage.mock.calls.map(([p]) => [p.path, p.overwrite])).toEqual([
      ['/p/a', false], ['/p/b', false], ['/p/a', true],
    ]);
  });

  it('「从本机复制」能一键全选，再点一次全部取消', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    const awb = (globalThis as unknown as { window: { electronAPI: { awb: Record<string, ReturnType<typeof vi.fn>> } } })
      .window.electronAPI.awb;
    awb.listLocalPackages.mockResolvedValue([
      { name: 'a', description: '', path: '/p/a', source: 'm' },
      { name: 'b', description: '', path: '/p/b', source: 'm' },
    ]);
    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.addPlugin' }));
    fireEvent.click(screen.getByText('addPackage.methodMachine'));
    fireEvent.click(await screen.findByLabelText(/addPackage\.selectAll/));
    expect(screen.getByRole('button', { name: /addPackage\.submitCopyCount/ })).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/addPackage\.selectAll/));
    // 第一个 checkbox 是「全选」，之后按顺序是 a/b
    expect((screen.getAllByRole('checkbox')[1] as HTMLInputElement).checked).toBe(false);
  });

  it('「添加插件」两个引擎都只有三种方式（没有手动创建）；skills.sh 链接被拒时，弹层里写出只支持 GitHub 的原因', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    addPackage.mockRejectedValue(new Error("Error invoking remote method 'awb:addPackage': Error: 插件只支持 github.com 上的插件文件夹链接。"));
    render(<AwbClaudePluginPage />);
    for (const engine of ['Claude Code', 'Codex']) {
      fireEvent.click(screen.getByRole('tab', { name: engine }));
      fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.addPlugin' }));
      expect(screen.queryByText('addPackage.methodManual')).toBeNull();
      for (const way of ['addPackage.methodLocal', 'addPackage.methodUrl', 'addPackage.methodMachine'])
        expect(screen.getByText(way)).toBeTruthy();
      fireEvent.click(screen.getByText('addPackage.methodUrl'));
      fireEvent.change(screen.getByLabelText('addPackage.fieldUrl'), { target: { value: 'https://skills.sh/acc/kit/acc' } });
      fireEvent.click(screen.getByRole('button', { name: 'addPackage.submitImport' }));
      expect(await screen.findByText('插件只支持 github.com 上的插件文件夹链接。')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'addPackage.cancel' }));
      await waitFor(() => expect(screen.queryByText('addPackage.methodUrl')).toBeNull());
    }
  });

  it('「从本机复制」全选后点取消，什么都不装', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    const awb = (globalThis as unknown as { window: { electronAPI: { awb: Record<string, ReturnType<typeof vi.fn>> } } })
      .window.electronAPI.awb;
    awb.listLocalPackages.mockResolvedValue([
      { name: 'a', description: '', path: '/p/a', source: 'm' },
      { name: 'b', description: '', path: '/p/b', source: 'm' },
    ]);
    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('button', { name: 'awbPlugin.addPlugin' }));
    fireEvent.click(screen.getByText('addPackage.methodMachine'));
    fireEvent.click(await screen.findByLabelText(/addPackage\.selectAll/));
    fireEvent.click(screen.getByRole('button', { name: 'addPackage.cancel' }));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(addPackage).not.toHaveBeenCalled();
  });
});
