import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import i18n from '@/i18n';
import { localizeSlashCommandDescription } from '@/lib/slashCommands';

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe('localizeSlashCommandDescription', () => {
  it('translates desktop and agent-builtin descriptions', () => {
    expect(
      localizeSlashCommandDescription(
        { kind: 'desktop', name: 'review', description: 'Review the current task' },
        i18n.t.bind(i18n),
      ),
    ).toBe(
      '另开一个无记忆、只读的评审任务，审阅当前任务。支持代码改动、文件、文档和图片。用法：/review [焦点或路径]',
    );
    expect(
      localizeSlashCommandDescription(
        { kind: 'agent-builtin', name: 'context', description: 'Visualize current context window usage' },
        i18n.t.bind(i18n),
      ),
    ).toContain('彩色网格');
  });

  it('uses persisted help-card source tags the same way as kind', () => {
    expect(
      localizeSlashCommandDescription(
        { source: 'desktop', name: 'help', description: 'Show the help card' },
        i18n.t.bind(i18n),
      ),
    ).toBe('显示帮助卡，列出当前所有可用命令和用法。');
  });

  it('leaves skill and plugin descriptions alone even when the name collides', () => {
    expect(
      localizeSlashCommandDescription(
        {
          kind: 'agent-skill',
          source: 'user',
          name: 'review',
          description: 'My project review skill',
        },
        i18n.t.bind(i18n),
      ),
    ).toBe('My project review skill');
  });

  it('falls back to the English description for /plan', () => {
    expect(
      localizeSlashCommandDescription(
        { kind: 'desktop', name: 'plan', description: '计划模式' },
        i18n.t.bind(i18n),
      ),
    ).toBe('计划模式');
  });
});
