// @vitest-environment jsdom
// Skill 预览用的是真的聊天 MarkdownRenderer：中文正文不能被切出链接、高亮之类的额外元素（第 2 轮盲评截图里「测」字发蓝，
// 查下来是 Windows ClearType 子像素抗锯齿的彩边，DOM 里本来就是纯文本；这里钉住「纯文本」这一半）；
// 指向本 Skill 文件的相对链接交给页面的 renderLink 接管成可点的按钮。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';

import { skillLinkTarget } from '../skills/skills';

afterEach(cleanup);

it('renders CJK prose as plain text and only turns links to skill files into buttons', () => {
  const open = vi.fn();
  const paths = ['SKILL.md', 'tests.md'];
  const { container } = render(
    <MarkdownRenderer
      workingDir=""
      allowPrivilegedLinks={false}
      content={'测试通过公开接口验证行为。好测试读起来像一份规格说明，为了好测而暴露内部状态。\n\n示例见 [tests.md](tests.md)，别的见 [x](missing.md)。'}
      renderLink={(href, children) => {
        const target = skillLinkTarget(href, 'SKILL.md', paths);
        return target ? <button type="button" onClick={() => open(target)}>{children}</button> : null;
      }}
    />,
  );
  const prose = container.querySelectorAll('p')[0];
  expect(prose.children).toHaveLength(0);
  expect(prose.textContent).toContain('好测而暴露');
  fireEvent.click(screen.getByRole('button', { name: 'tests.md' }));
  expect(open).toHaveBeenCalledWith('tests.md');
  expect(screen.queryByRole('button', { name: 'x' })).toBeNull();
});
