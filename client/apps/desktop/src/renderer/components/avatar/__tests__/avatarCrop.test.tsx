// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { AvatarCropDialog, clampOffset, cropRect } from '../AvatarCropDialog';
import { AvatarControl } from '../AvatarControl';

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

describe('头像裁剪', () => {
  it('偏移被限制在图片仍盖满取景框的范围内', () => {
    // 400x200 图，取景框 240：短边缩到 240，长边 480，左右各能挪 120
    expect(clampOffset({ x: 999, y: 999 }, { w: 400, h: 200 }, 1)).toEqual({ x: 120, y: 0 });
    expect(clampOffset({ x: -50, y: 0 }, { w: 400, h: 200 }, 1)).toEqual({ x: -50, y: 0 });
    // 放大到 2 倍后上下也能挪
    expect(clampOffset({ x: 0, y: 999 }, { w: 400, h: 200 }, 2).y).toBe(120);
  });

  it('居中不缩放时截出短边大小的正方形', () => {
    const r = cropRect({ x: 0, y: 0 }, { w: 400, h: 200 }, 1);
    expect(r).toEqual({ sx: 100, sy: 0, side: 200 });
    expect(cropRect({ x: 0, y: 0 }, { w: 400, h: 200 }, 2).side).toBe(100);
  });

  it('选中图片后弹出裁剪框，取消后不改头像；超过 256 KB 的图片也能选', () => {
    const onChange = vi.fn();
    render(<AvatarControl kind="employee" library value="" name="a" onChange={onChange} />);
    const big = new File([new Uint8Array(512 * 1024)], 'big.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [big] } });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('avatar.crop.title')).toBeTruthy();
    fireEvent.click(screen.getByText('avatar.crop.cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('图片加载失败时提示且不能保存', () => {
    const { container } = render(<AvatarCropDialog file={new File(['x'], 'a.png', { type: 'image/png' })} onCancel={() => {}} onConfirm={() => {}} />);
    fireEvent.error(document.body.querySelector('img')!);
    expect(screen.getByText('avatar.crop.loadFailed')).toBeTruthy();
    expect((screen.getByText('avatar.crop.save') as HTMLButtonElement).disabled).toBe(true);
    void container;
  });

  it('取景框和头像同形：圆角方形', () => {
    render(<AvatarCropDialog file={new File(['x'], 'a.png', { type: 'image/png' })} onCancel={() => {}} onConfirm={() => {}} />);
    const frame = document.body.querySelector<HTMLElement>('[data-avatar-crop-view] > div:last-child')!;
    expect(frame.style.borderRadius).toBe('53px');
  });

  it('保存输出 128 px 的 PNG', () => {
    const sizes: number[] = [];
    const toDataURL = vi
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockImplementation(function (this: HTMLCanvasElement) {
        sizes.push(this.width, this.height);
        return 'data:image/png;base64,AAAA';
      });
    const onConfirm = vi.fn();
    render(<AvatarCropDialog file={new File(['x'], 'a.png', { type: 'image/png' })} onCancel={() => {}} onConfirm={onConfirm} />);
    const img = document.body.querySelector('img')!;
    Object.defineProperty(img, 'naturalWidth', { value: 400 });
    Object.defineProperty(img, 'naturalHeight', { value: 400 });
    fireEvent.load(img);
    fireEvent.click(screen.getByText('avatar.crop.save'));
    expect(toDataURL).toHaveBeenCalledWith('image/png');
    expect(sizes).toEqual([128, 128]);
    expect(onConfirm).toHaveBeenCalledWith('data:image/png;base64,AAAA');
    toDataURL.mockRestore();
  });

  it('非图片文件直接提示，不弹裁剪框', () => {
    render(<AvatarControl kind="employee" library value="" name="a" onChange={() => {}} />);
    fireEvent.change(screen.getByTestId('avatar-file'), { target: { files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } });
    expect(screen.getByText('avatar.notImage')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
