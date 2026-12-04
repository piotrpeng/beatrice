import { describe, expect, it } from 'vitest';

import { formatValue, isLongText, keyChanges, lineDiff, type EmployeeRevision } from '../revisions';

const rev = (patch: Partial<EmployeeRevision>): EmployeeRevision => ({
  id: 'r1',
  space_id: 's',
  employee_id: 'e',
  actor_type: 'member',
  actor_id: 'u1',
  actor_name: 'Alice',
  run_id: null,
  run: null,
  action: 'update',
  field: 'model',
  old: 'm1',
  new: 'm2',
  users: {},
  created_at: '2026-10-26T00:00:00Z',
  ...patch,
});
const label = (k: string) => `<${k}>`;

describe('revisions', () => {
  it('formats short values per field', () => {
    expect(formatValue(rev({}), 'm2', label)).toBe('m2');
    expect(formatValue(rev({}), '', label)).toBe('<unset>');
    const owner = rev({ field: 'owner', users: { u1: 'Alice', u2: 'Bob' } });
    expect(formatValue(owner, 'u2', label)).toBe('Bob');
    const members = rev({ field: 'access_members', users: { u1: 'Alice' } });
    expect(formatValue(members, ['u1', 'gone'], label)).toBe('Alice, gone');
    expect(formatValue(members, [], label)).toBe('<unset>');
    expect(formatValue(rev({ field: 'access' }), 'space', label)).toBe('<access.space>');
    expect(formatValue(rev({ field: 'effort' }), 'high', label)).toBe('<effort.high>');
    expect(formatValue(rev({ field: 'memory_enabled' }), false, label)).toBe('<off>');
    expect(formatValue(rev({ field: 'max_concurrent' }), 3, label)).toBe('3');
    const skills = [
      { id: 'a', name: 'deploy', enabled: true },
      { id: 'b', name: 'review', enabled: false },
    ];
    expect(formatValue(rev({ field: 'skills' }), skills, label)).toBe('deploy, review <skillOff>');
  });

  it('env and mcp only expose key names', () => {
    const env = rev({
      field: 'custom_env',
      old: { keys: ['A'] },
      new: { keys: ['A', 'B'], added: ['B'], removed: [], changed: ['A'] },
    });
    expect(keyChanges(env)).toEqual({ added: ['B'], removed: [], changed: ['A'] });
    expect(keyChanges(rev({ field: 'custom_env', action: 'env_read', old: null, new: { keys: ['A'] } }))).toBeNull();
    expect(keyChanges(rev({}))).toBeNull();
  });

  it('library MCP shows names and marks disabled ones', () => {
    const mcp = rev({ field: 'mcp_library', old: [], new: [{ name: 'gitlab', enabled: true }, { name: 'jira', enabled: false }] });
    expect(formatValue(mcp, mcp.new, label)).toBe('gitlab, jira <skillOff>');
    expect(formatValue(mcp, [], label)).toBe('<unset>');
  });

  it('long text gets a line diff', () => {
    expect(isLongText(rev({ field: 'instructions', old: 'a\nb', new: 'a\nc' }))).toBe(true);
    expect(isLongText(rev({ field: 'instructions', old: '', new: 'x'.repeat(200) }))).toBe(true);
    expect(isLongText(rev({}))).toBe(false);
    expect(isLongText(rev({ field: 'skills', old: [], new: [] }))).toBe(false);
    expect(lineDiff('', 'x')).toEqual([{ kind: 'add', text: 'x' }]);
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'del', text: 'b' },
      { kind: 'same', text: 'c' },
      { kind: 'add', text: 'd' },
    ]);
  });
});
