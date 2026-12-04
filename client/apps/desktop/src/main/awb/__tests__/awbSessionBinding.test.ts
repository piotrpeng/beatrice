import { describe, expect, it } from 'vitest';

import { claudeResumeSessionId } from '../../../shared/awbProfile.js';
import {
  awbLogicalWorkspaceKey,
  decodeAwbSdkSessionId,
  readAwbSessionIdBinding,
} from '../chatTransport.js';

describe('AWB durable desktop→server session binding', () => {
  it('decodes awb:<id> sdkSessionId marker', () => {
    expect(decodeAwbSdkSessionId('awb:sess_abc')).toBe('sess_abc');
    expect(decodeAwbSdkSessionId('  awb:sess_xyz  ')).toBe('sess_xyz');
  });

  describe('readAwbSessionIdBinding (Server 会话绑定解析)', () => {
    it('prefers the live binding over the DB row', async () => {
      const live = await readAwbSessionIdBinding('ds1', {
        live: 'awb:sess_live',
        db: 'awb:sess_db',
      });
      expect(live).toBe('sess_live');
    });

    it('falls back to the DB binding when the live handle carries none', async () => {
      const live = await readAwbSessionIdBinding('ds2', {
        live: '01234567-89ab-cdef-0123-456789abcdef',
        db: 'awb:sess_db_only',
      });
      expect(live).toBe('sess_db_only');
    });

    it('decodes the live binding marker without consulting the DB', async () => {
      const live = await readAwbSessionIdBinding('ds3', {
        live: 'awb:sess_from_live',
      });
      expect(live).toBe('sess_from_live');
    });

    it('returns null when neither live nor DB carries a binding', async () => {
      expect(await readAwbSessionIdBinding('ds4', {})).toBeNull();
      expect(await readAwbSessionIdBinding('ds5', { db: null })).toBeNull();
      // resume 标识不是绑定标记,不冒充 sess_*。
      expect(await readAwbSessionIdBinding('ds6', { db: 'resume_deadbeef' })).toBeNull();
    });
  });

  it('claudeResumeSessionId drops binding markers and placeholders', () => {
    expect(claudeResumeSessionId('awb:sess_abc')).toBeUndefined();
    expect(claudeResumeSessionId('sess_abc')).toBeUndefined();
    expect(claudeResumeSessionId('resume_deadbeef')).toBeUndefined();
    expect(claudeResumeSessionId('<pending>')).toBeUndefined();
    expect(claudeResumeSessionId('  01234567-89ab-cdef-0123-456789abcdef  ')).toBe(
      '01234567-89ab-cdef-0123-456789abcdef',
    );
  });

  it('rejects non-AWB or empty markers', () => {
    expect(decodeAwbSdkSessionId(null)).toBeNull();
    expect(decodeAwbSdkSessionId(undefined)).toBeNull();
    expect(decodeAwbSdkSessionId('')).toBeNull();
    expect(decodeAwbSdkSessionId('sess_abc')).toBeNull();
    expect(decodeAwbSdkSessionId('resume_deadbeef')).toBeNull();
    expect(decodeAwbSdkSessionId('awb:')).toBeNull();
  });

  it('keys logical workspaces by normalized server, operator, and workspace', () => {
    const base = awbLogicalWorkspaceKey({ nodeId: 'NODE-A', operator: 'Alice' }, 'awb://project');
    expect(base).toBe(awbLogicalWorkspaceKey({ nodeId: 'node-a', operator: 'alice' }, 'project'));
    expect(base).not.toBe(awbLogicalWorkspaceKey({ nodeId: 'node-a', operator: 'bob' }, 'project'));
    expect(base).not.toBe(
      awbLogicalWorkspaceKey({ nodeId: 'node-b', operator: 'alice' }, 'project'),
    );
    expect(base).not.toBe(awbLogicalWorkspaceKey({ nodeId: 'node-a', operator: 'alice' }, 'other'));
  });

  /**
   * `ssh://host/dir` 项目在 Server 上跑在 scratch 工作区里。按原始路径取最后一段
   * 当工作区名, 两台机器上的同名目录会撞成同一个工作区 —— 缓存、绑定、改动捕获
   * 都会串到别人的项目上。
   */
  it('keys ssh projects by their Server scratch workspace, not the path tail', () => {
    const id = { nodeId: 'node-a', operator: 'alice' };
    const a = awbLogicalWorkspaceKey(id, 'ssh://web-1/srv/app');
    const b = awbLogicalWorkspaceKey(id, 'ssh://web-2/srv/app');
    expect(a).not.toBe(b);
    expect(a).not.toBe(awbLogicalWorkspaceKey(id, 'awb://app'));
    // 同一个项目重复取值必须稳定。
    expect(a).toBe(awbLogicalWorkspaceKey(id, 'ssh://web-1/srv/app'));
  });
});
