// Bundle src/bin/kwork-mcp-proxy.ts into a self-contained file deployable to
// the AWB execution node (/opt/awb/cc-mgr/kwork-mcp-proxy.cjs). Mirrors
// maker-kwork-ssh/build.mjs (LF normalization for deterministic cross-OS
// builds).

import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';

const normalizeEolPlugin = {
  name: 'normalize-eol-lf',
  setup(build) {
    build.onLoad({ filter: /\.(ts|js|mjs|cjs|json)$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8');
      const normalized = raw.replace(/\r\n/g, '\n');
      const ext = args.path.slice(args.path.lastIndexOf('.') + 1);
      const loader = ext === 'ts' ? 'ts' : ext === 'json' ? 'json' : 'js';
      return { contents: normalized, loader };
    });
  },
};

await esbuild.build({
  entryPoints: ['src/bin/kwork-mcp-proxy.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  // CommonJS for the same reason as kwork-ssh: the node image invokes
  // `node /opt/awb/cc-mgr/kwork-mcp-proxy.cjs` directly.
  format: 'cjs',
  outfile: 'dist/kwork-mcp-proxy.cjs',
  banner: { js: '' },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  plugins: [normalizeEolPlugin],
});

console.log('built dist/kwork-mcp-proxy.cjs');
