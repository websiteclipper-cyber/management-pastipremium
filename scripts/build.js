import { copyFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { files } from '../src/static-assets.js';

const root = new URL('../', import.meta.url);
for (const [route, file] of files) {
  if (route === '/') continue;
  const output = fileURLToPath(new URL('dist' + route, root));
  await mkdir(dirname(output), { recursive: true });
  await copyFile(new URL(file, root), output);
}
