import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Script } from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const [input, output, ...extra] = process.argv.slice(2);
if (!input || !output || extra.length) {
  throw new Error('Usage: node tools/update-wiki.mjs <extracted assets> <new review directory>');
}

const source = await realpath(input);
const destination = join(await realpath(dirname(resolve(output))), basename(resolve(output)));
const fromSource = relative(source, destination);
if (!fromSource || (!fromSource.startsWith('..' + sep) && fromSource !== '..')) {
  throw new Error('Choose a review directory outside the extracted patch.');
}
try {
  await lstat(destination);
  throw new Error('Review directory already exists: ' + destination);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const json = value => JSON.stringify(value, null, 2) + '\n';
const embedded = value => JSON.stringify(value).replaceAll('<', '\\u003c');
// Match the wiki's JSON serialization of signed zero in numeric coordinates.
const parseJson = text => JSON.parse(text, (_key, value) => Object.is(value, -0) ? 0 : value);
const pretty = value => String(value ?? '').replaceAll('_', ' ').replace(/\b\w/g, c => c.toUpperCase());

async function files(directory, prefix = '') {
  const paths = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) paths.push(...await files(join(directory, entry.name), path + '/'));
    else if (entry.isFile()) paths.push(path);
    else throw new Error('Unsupported archive entry: ' + path);
  }
  return paths.sort();
}

function section(html, marker) {
  const start = html.indexOf(marker) + marker.length;
  if (start < marker.length || html[start] !== '{') throw new Error('Missing embedded section ' + marker);
  let depth = 0;
  let quoted = false;
  for (let end = start; end < html.length; end++) {
    const char = html[end];
    if (quoted) {
      if (char === '\\') end++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      return { start, end: end + 1, value: parseJson(html.slice(start, end + 1)) };
    }
  }
  throw new Error('Unclosed embedded section ' + marker);
}

const original = await readFile(join(root, 'index.html'), 'utf8');
const sections = Object.fromEntries(Object.entries({
  data: '<script>const D=',
  icons: ', icons=',
  artwork: 'const artwork=',
  navArt: 'const navArt=',
  artworkStats: 'const artworkStats=',
}).map(([key, marker]) => [key, section(original, marker)]));
const groupsScript = original.match(/^const groups=(\{[^\n]+\});\r?$/m);
if (!groupsScript) throw new Error('Missing wiki category mapping');
const groups = new Script('(' + groupsScript[1] + ')').runInNewContext();

const previousData = sections.data.value;
const previousIcons = sections.icons.value;
const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
const data = Object.create(null);
const icons = Object.create(null);
const manifest = { format: 1, icons: Object.create(null), dungeons: Object.create(null), models: Object.create(null) };
const dataPaths = (await files(join(source, 'data'))).filter(path => path.endsWith('.json'));
for (const path of dataPaths) {
  data[path.slice(0, -5)] = parseJson((await readFile(join(source, 'data', path), 'utf8')).replace(/^\uFEFF/, ''));
}
// The public almanac only catalogs released classes.
const unpublishedClasses = [...(previousData.classes?.planned ?? []), ...(data.classes?.planned ?? [])];
const unpublishedNames = [...new Set(unpublishedClasses.flatMap(record => [record.id, record.display_name])
  .filter(value => typeof value === 'string' && value))];
const unpublishedClassPatterns = unpublishedNames.map(value =>
  new RegExp('(?<![a-z0-9])' + value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z0-9])', 'i'));
const mentionsUnpublishedClass = text => unpublishedClassPatterns.some(pattern => pattern.test(text));
if (previousData.classes) delete previousData.classes.planned;
if (data.classes) delete data.classes.planned;

const developerText = /\b(?:docs\/|deploy\/|TODO\b|FIXME\b|REPLACE-ME|developer only|dev[- ]only|compile time|--lint|runbook|do not ship|owner:|test fixture)/i;

function stripDeveloperMetadata(value) {
  if (Array.isArray(value)) {
    for (const entry of value) stripDeveloperMetadata(entry);
  } else if (object(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (['$comment', '_comment', '_doc'].includes(key) ||
          (typeof entry === 'string' && developerText.test(entry))) {
        delete value[key];
      } else {
        stripDeveloperMetadata(entry);
      }
    }
  }
}

function publicData(datasets) {
  for (const key of Object.keys(datasets)) {
    if (key.startsWith('fixtures/') || key === 'moderation') delete datasets[key];
  }
  if (datasets.journal_places) delete datasets.journal_places.note;
  for (const region of datasets.regions?.regions ?? []) {
    for (const key of ['note', 'auth', 'ping']) delete region[key];
  }
  stripDeveloperMetadata(datasets);
}

publicData(previousData);
publicData(data);
if (!data.items?.items?.length || !data.abilities?.abilities?.length || !data.pets?.species?.length ||
    !data.pets?.breeding?.length || !data.journal_places?.sellers || !data.crops?.crops?.length ||
    !data.ranching?.pens?.length || !data.life_rewards?.shipping) {
  throw new Error('Patch is missing required wiki datasets or changed their schema.');
}
for (const folder of ['icons', 'dungeons', 'models']) {
  const entries = await files(join(source, folder), folder + '/');
  if (!entries.length) throw new Error('Empty patch directory: ' + folder);
  for (const path of entries) {
    if (mentionsUnpublishedClass(path)) continue;
    const bytes = await readFile(join(source, path));
    manifest[folder][path] = digest(bytes);
    const type = mime[extname(path).toLowerCase()];
    if (folder === 'icons' && type) icons[path] = 'data:' + type + ';base64,' + bytes.toString('base64');
  }
}

let priorManifest;
try {
  priorManifest = JSON.parse(await readFile(join(root, 'patch-assets.json'), 'utf8'));
  if (priorManifest.format !== 1) throw new Error('Unsupported prior asset manifest');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const embeddedHashes = Object.fromEntries(Object.entries(previousIcons).filter(([path]) => !mentionsUnpublishedClass(path)).map(([path, uri]) => {
  const match = /^data:image\/[^;,]+;base64,(.*)$/.exec(uri);
  if (!match) throw new Error('Unexpected embedded icon format: ' + path);
  return [path, digest(Buffer.from(match[1], 'base64'))];
}));

function assetDiff(before, after) {
  if (!before) return { inventoried: Object.keys(after).length, previousSnapshot: false };
  const added = [], removed = [], changed = [];
  for (const path of Object.keys(before).sort()) {
    if (!Object.hasOwn(after, path)) removed.push(path);
    else if (before[path] !== after[path]) changed.push(path);
  }
  for (const path of Object.keys(after)) if (!Object.hasOwn(before, path)) added.push(path);
  return { added, removed, changed, unchanged: Object.keys(after).length - added.length - changed.length };
}

const assets = {
  embeddedIcons: assetDiff(embeddedHashes, Object.fromEntries(Object.keys(icons).map(path => [path, manifest.icons[path]]))),
  archiveIcons: assetDiff(priorManifest?.icons, manifest.icons),
  dungeons: assetDiff(priorManifest?.dungeons, manifest.dungeons),
  models: assetDiff(priorManifest?.models, manifest.models),
};

function keyFor(records, candidates) {
  for (const field of candidates) {
    const values = records.map(record => object(record) && record[field]);
    if (values.every(value => (typeof value === 'string' && value !== '') || typeof value === 'number') &&
        new Set(values).size === values.length) return field;
  }
}

const identityFields = ['id', 'item_id', 'child', 'piece', 'item', 'seed', 'character_id', 'emote', 'name', 'level'];
function matchField(before, after) {
  const first = before.length ? before : after;
  const second = after.length ? after : before;
  return identityFields.find(key => keyFor(first, [key]) && keyFor(second, [key]));
}

const change = (changes, path, before, after, match) => {
  const kind = before === undefined ? 'added' : after === undefined ? 'removed' : 'changed';
  changes.push({ kind, path, ...(match && { match }), ...(before !== undefined && { before }),
    ...(after !== undefined && { after }) });
};

function compare(before, after, path, changes) {
  if (isDeepStrictEqual(before, after)) return;
  if (object(before) && object(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)].sort())) {
      compare(Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined, [...path, key], changes);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const field = matchField(before, after);
    if (field) {
      const old = new Map(before.map(value => [value[field], value]));
      const current = new Map(after.map(value => [value[field], value]));
      for (const id of new Set([...old.keys(), ...current.keys()])) {
        compare(old.get(id), current.get(id), [...path, { key: field, value: id }], changes);
      }
      const oldOrder = [...old.keys()].filter(id => current.has(id));
      const newOrder = [...current.keys()].filter(id => old.has(id));
      if (!isDeepStrictEqual(oldOrder, newOrder)) change(changes, path, oldOrder, newOrder, 'record order by ' + field);
    } else {
      change(changes, path, before, after, 'whole array without a unique record key');
    }
    return;
  }
  change(changes, path, before, after);
}

const changes = Object.create(null);
for (const dataset of new Set([...Object.keys(previousData), ...Object.keys(data)].sort())) {
  const entries = [];
  compare(previousData[dataset], data[dataset], [], entries);
  if (entries.length) changes[dataset] = entries;
}

const artwork = Object.create(null);
const artworkStats = Object.create(null);
const items = new Map(data.items.items.map(item => [item.id, item]));
const pets = new Map(data.pets.species.map(pet => [pet.id, pet]));
const display = id => items.get(id)?.display_name || pets.get(id)?.display_name || pets.get(id)?.name || pretty(id);
const oldArtwork = sections.artwork.value;

function assignArt(file, key, record, index, previousIndex) {
  const group = groups[file] || pretty(file);
  const id = record.id;
  const output = record.output?.item || record.piece || record.item;
  const linkedItem = items.get(output);
  const previous = previousIndex === undefined ? null : oldArtwork[file + '|' + key + '|' + previousIndex];
  const title = index === '' ? pretty(key) : record.display_name || record.name || record.title ||
    display(output || id || record.child || key + ' ' + (index + 1));
  const candidates = [record.icon, id && ('icons/' + file + '/' + id + '.png'),
    id && ('icons/' + file + '/' + id + '.jpg'), id && ('icons/' + id + '.png'),
    linkedItem?.icon, output && ('icons/' + output + '.png')];
  const crop = file === 'crops' && record.harvest && items.get(record.harvest.item)?.icon;
  let path;
  let status = 'Missing individual art';
  if (previous?.[0] && previous[1] === 'Original' && icons[previous[0]]) {
    path = previous[0];
    status = previous[1];
  }
  if (record.icon && icons[record.icon]) {
    path = record.icon;
    status = 'Original';
  } else if (!path) {
    path = candidates.find(candidate => candidate && icons[candidate]);
    if (path) status = 'Original';
  }
  if (!path && previous?.[0] && icons[previous[0]]) {
    path = previous[0];
    status = previous[1];
  }
  if (!path && crop && icons[crop]) {
    path = crop;
    status = 'Resource illustration';
  }
  artwork[file + '|' + key + '|' + index] = [path ?? null, status, title];
  const counts = artworkStats[group] ??= Object.create(null);
  counts[status] = (counts[status] ?? 0) + 1;
}

for (const [file, dataset] of Object.entries(data)) {
  if (file.startsWith('fixtures/')) continue;
  for (const [key, value] of Object.entries(dataset ?? {})) {
    const before = previousData[file]?.[key];
    if (Array.isArray(value)) {
      const old = Array.isArray(before) ? before : [];
      const field = matchField(old, value);
      const oldIndices = field ? new Map(old.map((record, index) => [record[field], index])) : null;
      value.forEach((record, index) => {
        if (!record || typeof record !== 'object') return;
        let previousIndex = oldIndices?.get(record[field]);
        if (!field && isDeepStrictEqual(old[index], record)) previousIndex = index;
        assignArt(file, key, record, index, previousIndex);
      });
    } else if (object(value)) assignArt(file, key, value, '', object(before) ? '' : undefined);
  }
}

const navArt = Object.fromEntries(Object.entries(sections.navArt.value).filter(([, path]) => icons[path]));
const updates = { data, icons, artwork, artworkStats, navArt };
if (original.includes('\nconst newEntries=') && Object.keys(changes).length) {
  sections.newEntries = section(original, '\nconst newEntries=');
  const additions = Object.create(null);
  for (const [file, entries] of Object.entries(changes)) {
    for (const { kind, path: [group, identity, ...fields] } of entries) {
      if (kind !== 'added' || fields.length || !identity?.key) continue;
      (additions[file + '|' + group] ??= []).push([identity.key, identity.value]);
    }
  }
  updates.newEntries = additions;
}
let html = original;
for (const [key, value] of Object.entries(updates)
  .sort(([a], [b]) => sections[b].start - sections[a].start)) {
  const { start, end } = sections[key];
  html = html.slice(0, start) + embedded(value) + html.slice(end);
}
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!script) throw new Error('Generated wiki script is missing');
new Script(script, { filename: 'index.html' });

const changedDatasets = Object.entries(changes).map(([dataset, entries]) => ({
  dataset, ...Object.fromEntries(['added', 'removed', 'changed'].map(kind =>
    [kind, entries.filter(entry => entry.kind === kind).length])),
}));
const report = { baseline: { indexSha256: digest(original), datasets: Object.keys(previousData).length },
  patch: { datasets: Object.keys(data).length }, changedDatasets, assets, changes };
if ([html, JSON.stringify(manifest), JSON.stringify(report)].some(mentionsUnpublishedClass)) {
  throw new Error('An unreleased class is referenced outside the planned class list. Review the patch before exporting.');
}
const summary = [
  '# Moonbound patch review', '',
  'Compared ' + report.baseline.datasets + ' embedded datasets against ' + report.patch.datasets +
    ' patch datasets. The counts below describe diff entries. A changed array without a unique record key appears with its complete previous and current values.', '',
  '| Dataset | Added | Removed | Changed |', '| --- | ---: | ---: | ---: |',
  ...changedDatasets.map(row => '| ' + row.dataset + ' | ' + row.added + ' | ' + row.removed + ' | ' + row.changed + ' |'),
  '', '## Assets', '',
  ...Object.entries(assets).map(([key, value]) => value.previousSnapshot === false
    ? '- ' + key + ' · inventoried ' + value.inventoried + ' files. No previous archive inventory is available.'
    : '- ' + key + ' · ' + value.added.length + ' added, ' + value.removed.length + ' removed, ' +
      value.changed.length + ' changed, ' + value.unchanged + ' unchanged.'),
  '', 'See `changes.json` for paths and previous and current values. Asset changes are byte comparisons.', '',
].join('\n');

const staging = await mkdtemp(destination + '.staging-');
await Promise.all([
  writeFile(join(staging, 'index.html'), html),
  writeFile(join(staging, 'patch-assets.json'), json(manifest)),
  writeFile(join(staging, 'changes.json'), json(report)),
  writeFile(join(staging, 'REVIEW.md'), summary),
]);
await rename(staging, destination);
console.log('Wrote review for ' + changedDatasets.length + ' changed datasets to ' + destination);
