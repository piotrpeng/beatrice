// Modified by the Kwork project.
import { describe, expect, it } from 'vitest';

import {
  prepareRemoteClaudeEnv,
  resolveRemoteClaudeConfigDir,
} from '../src/remote-claude-env.js';

describe('remote Claude environment', () => {
  it('resolves the Cindy-managed config directory under the remote POSIX home', () => {
    expect(resolveRemoteClaudeConfigDir('/Users/david')).toBe(
      '/Users/david/.xdt-server/v1/claude-home',
    );
  });

  it('replaces a Windows controller path without mutating the input env', () => {
    const controllerEnv = {
      ANTHROPIC_API_KEY: 'sk-gw',
      CLAUDE_CONFIG_DIR: 'C:\\Users\\Admin\\AppData\\Roaming\\Cindy-dev2\\claude-home',
    };

    const remoteEnv = prepareRemoteClaudeEnv(controllerEnv, '/Users/david');

    expect(remoteEnv).toEqual({
      ANTHROPIC_API_KEY: 'sk-gw',
      CLAUDE_CONFIG_DIR: '/Users/david/.xdt-server/v1/claude-home',
    });
    expect(controllerEnv.CLAUDE_CONFIG_DIR).toContain('C:\\Users\\Admin');
  });

  it('copies AWB-hosted OAuth env from process.env when desktop stripped it', () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'node-access';
    try {
      const remoteEnv = prepareRemoteClaudeEnv({ ANTHROPIC_MODEL: 'claude-sonnet-4-5' }, '/home/op');
      expect(remoteEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('node-access');
      expect(remoteEnv.ANTHROPIC_MODEL).toBe('claude-sonnet-4-5');
      expect(remoteEnv.CLAUDE_CODE_ENTRYPOINT).toBe('claude-vscode');
      expect(remoteEnv.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL).toBe('1');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });

  it('forces claude-vscode even when desktop left sdk-ts on the session env', () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'node-access';
    try {
      const remoteEnv = prepareRemoteClaudeEnv(
        { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' },
        '/home/op',
      );
      expect(remoteEnv.CLAUDE_CODE_ENTRYPOINT).toBe('claude-vscode');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });

  it('does not set the oauth entrypoint gate without a subscription token', () => {
    const remoteEnv = prepareRemoteClaudeEnv({ ANTHROPIC_API_KEY: 'gw' }, '/home/op');
    expect(remoteEnv.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(remoteEnv.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL).toBeUndefined();
  });

  it('does not overwrite an explicit session OAuth token', () => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'node-access';
    try {
      const remoteEnv = prepareRemoteClaudeEnv(
        { CLAUDE_CODE_OAUTH_TOKEN: 'desktop-access' },
        '/home/op',
      );
      expect(remoteEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('desktop-access');
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });
});
