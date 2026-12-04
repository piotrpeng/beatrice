// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AwbCreateProjectDialog } from '../AwbCreateProjectDialog';
import { refreshKnownAwbProjects } from '@/hooks/useKnownAwbProjects';

vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, args?: { message?: string }) => args?.message ? `${key}: ${args.message}` : key,
}) }));
vi.mock('@/hooks/useKnownAwbProjects', () => ({ refreshKnownAwbProjects: vi.fn(async () => {}) }));

const key = (suffix: string) => `ccAgent.sidebar.blankProject.${suffix}`;
let rpc: ReturnType<typeof vi.fn>;
beforeEach(() => {
  rpc = vi.fn(async () => ({ result: { name: 'acc-blank' } }));
  Object.assign(window, { electronAPI: { platform: 'win32', awb: { rpc } } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function setup() {
  const onCreated = vi.fn();
  const onOpenChange = vi.fn();
  render(<AwbCreateProjectDialog open onCreated={onCreated} onOpenChange={onOpenChange} />);
  const input = screen.getByRole('textbox', { name: key('name') });
  const submit = screen.getByRole('button', { name: key('create') });
  return { input, submit, onCreated, onOpenChange };
}

describe('新建空白项目', () => {
  it('trim 后直接创建 Server 工作区、刷新项目列表，并把逻辑路径交给新任务页', async () => {
    const { input, submit, onCreated, onOpenChange } = setup();
    fireEvent.change(input, { target: { value: '  acc-blank  ' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('awb://acc-blank'));
    expect(rpc.mock.calls).toEqual([['workspace_create', { name: 'acc-blank' }]]);
    expect(refreshKnownAwbProjects).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each(['', '   ', '.', '..', 'bad/name', 'bad\\name', 'bad..name', 'default', 'a'.repeat(129), '中'.repeat(86)])(
    '拒绝无效、保留或超过字符/UTF-8 字节上限的名称 %s', (name) => {
      const { input, submit } = setup();
      fireEvent.change(input, { target: { value: name } });
      expect((submit as HTMLButtonElement).disabled).toBe(true);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it.each(['a'.repeat(128), '中'.repeat(85)])('允许服务端上限内的名称', async (name) => {
    const { input, onCreated } = setup();
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(`awb://${name}`));
  });

  it('重名不打开已有项目，保留输入供用户换名后重试', async () => {
    rpc.mockRejectedValueOnce(new Error('workspace already exists: acc-blank'));
    const { input, submit, onCreated, onOpenChange } = setup();
    fireEvent.change(input, { target: { value: 'acc-blank' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', key('alreadyExists'));
    expect(onCreated).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect((input as HTMLInputElement).value).toBe('acc-blank');
    fireEvent.change(input, { target: { value: 'acc-blank-2' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('awb://acc-blank-2'));
  });

  it('创建期间阻止重复提交和关闭，失败显示原因且可重试', async () => {
    let reject!: (err: Error) => void;
    rpc.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const { input, submit, onOpenChange, onCreated } = setup();
    fireEvent.change(input, { target: { value: 'acc-blank' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(submit);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(rpc).toHaveBeenCalledOnce();
    expect(onOpenChange).not.toHaveBeenCalled();
    reject(new Error('network unavailable'));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', `${key('failed')}: network unavailable`);
    fireEvent.click(screen.getByRole('button', { name: key('create') }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('awb://acc-blank'));
  });

  it('取消不创建工作区；中文输入法确认不误提交', () => {
    const { input, onCreated, onOpenChange } = setup();
    fireEvent.change(input, { target: { value: 'acc-blank' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(rpc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCreated).not.toHaveBeenCalled();
  });
});
