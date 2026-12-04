import { describe, expect, it } from 'vitest';
import { isAwbDefaultWorkdir, isDialogueWorkdir } from '../dialogueWorkdir';

describe('isDialogueWorkdir', () => {
  it('无目录与 AWB default 是对话', () => {
    expect(isDialogueWorkdir(null)).toBe(true);
    expect(isDialogueWorkdir('  ')).toBe(true);
    expect(isDialogueWorkdir('default')).toBe(true);
    expect(isDialogueWorkdir('awb://default')).toBe(true);
    expect(isDialogueWorkdir('awb://default/sub')).toBe(true);
  });

  it('项目目录不是对话', () => {
    expect(isDialogueWorkdir('awb://my-project')).toBe(false);
    expect(isDialogueWorkdir('ssh://host/dir')).toBe(false);
    expect(isDialogueWorkdir('/home/me/proj')).toBe(false);
    expect(isAwbDefaultWorkdir('awb://defaults')).toBe(false);
  });

  it('本机老对话的管理目录只在 sessionId 对得上时算对话', () => {
    const dir = 'C:\\Users\\me\\AppData\\dialogues\\2026-01-02\\sess-1';
    expect(isDialogueWorkdir(dir, 'sess-1')).toBe(true);
    expect(isDialogueWorkdir(`${dir}/`, 'sess-1')).toBe(true);
    expect(isDialogueWorkdir(dir, 'sess-2')).toBe(false);
    expect(isDialogueWorkdir(dir)).toBe(false);
  });
});
