// @vitest-environment jsdom
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';

import { markdownToDoc, TeamMention } from '../../comments/CommentEditor';
import { RICH_EXTENSIONS, richToMarkdown } from '../../comments/richMarkdown';
import { mentionMarkdown, mentionText } from '../../issues/mentions';
import { toPreview } from '../model';

const schema = getSchema([Document, Paragraph, Text, HardBreak, TeamMention, ComposerListItem, ComposerBulletList, ComposerOrderedList, ...RICH_EXTENSIONS]);
const rt = (md: string) => richToMarkdown(schema.nodeFromJSON(markdownToDoc(md, true)).content);

describe('/ 选的技能', () => {
  it('写成 [/名](slash://skill/id)，编辑器里是 skill 提及，导出回同一串', () => {
    const md = `用 ${mentionMarkdown('skill', 'k1', 'review')} 看一下`;
    expect(md).toBe('用 [/review](slash://skill/k1) 看一下');
    expect(JSON.stringify(markdownToDoc(md, true))).toContain('"kind":"skill"');
    expect(rt(md)).toBe(md);
  });

  it('纯文本显示成 /名；列表预览里技能写成 /名', () => {
    expect(mentionText('skill', 'review')).toBe('/review');
    expect(toPreview('看 [/review](slash://skill/k1) 吧')).toBe('看 /review 吧');
  });
});
