// Runs after `expo export --platform web`: writes the service worker and stamps the app version.
// The version is a hash of the exported files, so deploying the same build twice is not an update.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLACEHOLDER = '__APP_VERSION__';
const root = join(fileURLToPath(import.meta.url), '..', '..');
const client = join(root, 'dist', 'client');
const server = join(root, 'dist', 'server');

const list = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

const pages = list(server).filter((file) => file.endsWith('.html'));
const stamped = pages.filter((file) => readFileSync(file, 'utf8').includes(PLACEHOLDER));
if (stamped.length === 0) {
  throw new Error(`No page with ${PLACEHOLDER} in dist/server. Run "expo export --platform web" first.`);
}

const chunks = list(join(client, '_expo', 'static'))
  .filter((file) => /\.(js|css)$/.test(file))
  .map((file) => `/${relative(client, file).split(sep).join('/')}`);
if (chunks.length === 0) throw new Error('No JS chunks in dist/client/_expo/static.');

const template = readFileSync(join(root, 'scripts', 'sw.template.js'), 'utf8');
const hash = createHash('sha256').update(template).update(chunks.join('\n'));
for (const file of pages) hash.update(readFileSync(file));
const version = hash.digest('hex').slice(0, 12);

for (const file of stamped) writeFileSync(file, readFileSync(file, 'utf8').replaceAll(PLACEHOLDER, version));
writeFileSync(
  join(client, 'sw.js'),
  template.replace(PLACEHOLDER, version).replace('__CHUNKS__', JSON.stringify(chunks, null, 2)),
);
writeFileSync(join(client, 'version.json'), JSON.stringify({ version }));
console.log(`PWA ${version}: ${stamped.length} pages, ${chunks.length} chunks in the service worker`);
