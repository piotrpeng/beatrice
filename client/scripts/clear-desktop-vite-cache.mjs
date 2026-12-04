#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function clearDesktopViteCaches(root = clientRoot) {
  const cacheDirs = [
    path.join(root, 'apps', 'desktop', '.vite'),
    path.join(root, 'apps', 'desktop', 'node_modules', '.vite'),
  ];
  for (const cacheDir of cacheDirs) fs.rmSync(cacheDir, { recursive: true, force: true });
  return cacheDirs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const cacheDir of clearDesktopViteCaches()) console.log(`==> Cleared Vite cache: ${cacheDir}`);
}
