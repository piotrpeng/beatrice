// @vitest-environment jsdom
/**
 * markdownMermaidBlock.test.tsx
 * ---------------------------------------------------------------------------
 * #36: mermaid fenced blocks must not parse/render while the streaming fence is
 * still growing, and must not render after the effect was cancelled — including
 * the auto-repair retry path.
 *
 * The mermaid module is mocked so the assertions are about call ordering, not
 * actual SVG layout.
 */

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(async (_source: string): Promise<void> => undefined),
  render: vi.fn(async (_id: string, _source: string) => ({
    svg: '<svg data-testid="mermaid-svg"><text>diagram</text></svg>',
  })),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

import { MarkdownMermaidBlock } from '../MarkdownMermaidBlock';

const CLOSED_SOURCE = 'flowchart TD\n  A --> B';

beforeEach(() => {
  mermaidMock.initialize.mockReset();
  mermaidMock.parse.mockReset().mockResolvedValue(undefined);
  mermaidMock.render.mockReset().mockResolvedValue({
    svg: '<svg data-testid="mermaid-svg"><text>diagram</text></svg>',
  });
});

afterEach(() => cleanup());

describe('流式未闭合围栏', () => {
  it('代码块还没闭合时先不 parse / render，按源码占位', async () => {
    const { container } = render(
      <MarkdownMermaidBlock
        raw={CLOSED_SOURCE}
        streaming
        unterminatedSource={CLOSED_SOURCE}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(mermaidMock.parse).not.toHaveBeenCalled();
    expect(mermaidMock.render).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mermaid-svg"]')).toBeNull();
    expect(container.querySelector('code.language-mermaid')?.textContent).toBe(CLOSED_SOURCE);
  });

  it('同一段源码在围栏闭合后（streaming 仍为 true）正常出图', async () => {
    const { container } = render(
      <MarkdownMermaidBlock raw={CLOSED_SOURCE} streaming unterminatedSource={null} />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-testid="mermaid-svg"]')).toBeTruthy();
    });
    expect(mermaidMock.parse).toHaveBeenCalledWith(CLOSED_SOURCE);
    expect(mermaidMock.render).toHaveBeenCalledWith(expect.any(String), CLOSED_SOURCE);
  });

  it('只压制命中文末未闭合围栏的那一块，已闭合的图不受影响', async () => {
    const { container } = render(
      <MarkdownMermaidBlock
        raw={CLOSED_SOURCE}
        streaming
        unterminatedSource={'flowchart TD\n  C --> D'}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-testid="mermaid-svg"]')).toBeTruthy();
    });
    expect(mermaidMock.parse).toHaveBeenCalledWith(CLOSED_SOURCE);
  });
});

describe('parse 之后的 cancelled 检查', () => {
  it('parse 未返回就卸载：不再调用 render()', async () => {
    let releaseParse!: () => void;
    mermaidMock.parse.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseParse = resolve;
        }),
    );

    const view = render(<MarkdownMermaidBlock raw={CLOSED_SOURCE} />);
    await waitFor(() => expect(mermaidMock.parse).toHaveBeenCalledTimes(1));

    view.unmount();
    releaseParse();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mermaidMock.render).not.toHaveBeenCalled();
  });

  it('自动修复分支：修复后的 parse 未返回就卸载，也不再调用 render()', async () => {
    // `A[hello: world]` 含冒号 → repairMermaidSource 会补引号，进入重试分支。
    const repairMe = 'flowchart TD\n  A[hello: world] --> B';
    let releaseRepairParse!: () => void;
    mermaidMock.parse
      .mockRejectedValueOnce(new Error('syntax error'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseRepairParse = resolve;
          }),
      );

    const view = render(<MarkdownMermaidBlock raw={repairMe} />);
    await waitFor(() => expect(mermaidMock.parse).toHaveBeenCalledTimes(2));

    view.unmount();
    releaseRepairParse();
    await act(async () => {
      await Promise.resolve();
    });

    expect(mermaidMock.render).not.toHaveBeenCalled();
  });
});
