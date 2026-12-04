// Bundle src/bin/kwork-docs.ts into a self-contained file deployable to
// the AWB execution node (/opt/awb/cc-mgr/kwork-docs.cjs). Mirrors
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
  entryPoints: ['src/bin/kwork-docs.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  // CommonJS for the same reason as kwork-ssh: the node image invokes
  // `node /opt/awb/cc-mgr/kwork-docs.cjs` directly.
  format: 'cjs',
  outfile: 'dist/kwork-docs.cjs',
  // read_sheet 用 createRequire(import.meta.url) 找 jszip / exceljs；CJS 输出里 import.meta 是空的，
  // 这里把它换成本文件自己的 file URL，运行期就按 /opt/awb/cc-mgr/node_modules 解析。
  banner: { js: "const __kworkImportMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__kworkImportMetaUrl' },
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  plugins: [normalizeEolPlugin],
});

console.log('built dist/kwork-docs.cjs');
