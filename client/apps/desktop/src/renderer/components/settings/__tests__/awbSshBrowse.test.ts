import { describe, expect, it } from 'vitest';

import {
  alreadyAdded,
  defaultProjectName,
  displayProjectName,
  filterBrowsableEntries,
  normalizeProjectDir,
  parentOf,
  parseSshListResult,
} from '../awbSshBrowse';

describe('awbSshBrowse helpers', () => {
  it('normalizes trailing slashes except the root', () => {
    expect(normalizeProjectDir('/')).toBe('/');
    expect(normalizeProjectDir('/home/dev/')).toBe('/home/dev');
    expect(normalizeProjectDir('  /srv/app  ')).toBe('/srv/app');
  });

  it('treats a trailing slash as the same added project', () => {
    expect(alreadyAdded(['/home/dev'], '/home/dev/')).toBe(true);
    expect(alreadyAdded(['/home/dev'], '/home/other')).toBe(false);
  });

  it('walks to the parent until root', () => {
    expect(parentOf('/home/dev/app')).toBe('/home/dev');
    expect(parentOf('/home')).toBe('/');
    expect(parentOf('/')).toBeNull();
  });

  it('keeps directories and links, drops files, and hides dot dirs by default', () => {
    const entries = filterBrowsableEntries(
      [
        { name: 'src', type: 'dir' },
        { name: 'README.md', type: 'file' },
        { name: 'shared', type: 'link' },
        { name: '.cache', type: 'dir' },
        { name: '.', type: 'dir' },
      ],
      '/home/dev',
      false,
    );
    expect(entries).toEqual([
      { name: 'src', kind: 'dir', childPath: '/home/dev/src' },
      { name: 'shared', kind: 'symlink', childPath: '/home/dev/shared' },
    ]);
  });

  it('includes hidden directories when asked', () => {
    const entries = filterBrowsableEntries(
      [{ name: '.ssh', type: 'dir' }],
      '/home/dev',
      true,
    );
    expect(entries).toEqual([{ name: '.ssh', kind: 'dir', childPath: '/home/dev/.ssh' }]);
  });

  it('defaults the project name to the last path segment', () => {
    expect(defaultProjectName('/home/dev/epm-platform')).toBe('epm-platform');
    expect(defaultProjectName('/home/dev/epm-platform/')).toBe('epm-platform');
    expect(defaultProjectName('/')).toBe('/');
  });

  it('treats a stored full path as unnamed', () => {
    expect(displayProjectName('/home/dev/app', '/home/dev/app')).toBe('app');
    expect(displayProjectName('生产部署', '/home/dev/app')).toBe('生产部署');
  });

  it('reads the resolved path from ssh_fs_list', () => {
    expect(parseSshListResult({ path: '/home/dev', entries: [{ name: 'src' }] }, '~')).toEqual({
      path: '/home/dev',
      entries: [{ name: 'src' }],
    });
    expect(parseSshListResult(null, '~')).toEqual({ path: '~', entries: [] });
  });
});
