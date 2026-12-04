// Bundle src/bin/kwork-ssh.ts into a self-contained ESM file deployable to
// the AWB execution node (/opt/awb/cc-mgr/kwork-ssh.mjs). Uses esbuild
// programmatically, mirroring maker-cc-manager/build.mjs (LF normalization for
// deterministic cross-OS builds; ssh2 + MCP SDK are bundled as-is).

import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';

const normalizeEolPlugin = {
  name: 'normalize-eol-lf',
  setup(build) {
    build.onLoad({ filter: /\.(ts|js|mjs|cjs|json)$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8');
      const normalized = raw.replace(/\r\n/g, '\n');
      const ext = args.path.slice(args.path.lastIndexOf('.') + 1);
      const loader =
        ext === 'ts' ? 'ts' : ext === 'json' ? 'json' : 'js';
      return { contents: normalized, loader };
    });
  },
};

await esbuild.build({
  entryPoints: ['src/bin/kwork-ssh.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  // ssh2 is a CommonJS library that does dynamic require('net') at load; an
  // ESM bundle chokes on that ("Dynamic require of net is not supported"), so
  // emit CommonJS and run via node /opt/awb/cc-mgr/kwork-ssh.cjs.
  format: 'cjs',
  outfile: 'dist/kwork-ssh.cjs',
  // No shebang banner: the node image runs `node /opt/awb/cc-mgr/kwork-ssh.cjs`
  // explicitly, and a `#!/usr/bin/env node` first line breaks direct `node` ESM/CJS
  // invocation in some Node versions.
  banner: { js: '' },
  // cpu-features is ssh2's OPTIONAL native accelerator. When it can't be
  // bundled, ssh2 falls back to its built-in JS crypto paths at runtime, so
  // leave it external (it also won't be present on the node image).
  external: ['cpu-features'],
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  plugins: [normalizeEolPlugin],
});

// Remote file-service daemon: uploaded to ~/.kwork-fs/<version>/file-service.mjs
// and exec'd on a long-lived SSH channel. ESM so import.meta.url works; no ssh2.
await esbuild.build({
  entryPoints: ['src/fileservice/daemon.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/file-service.mjs',
  banner: { js: '' },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  plugins: [normalizeEolPlugin],
});

console.log('built dist/kwork-ssh.cjs');
console.log('built dist/file-service.mjs');
