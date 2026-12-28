import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { parse } from '@babel/parser';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { sourcePath, vendorManifest } from './make-drift.js';
import { localFiles, vendorEdits } from './make-vendor-lock.js';

export const ATOMICAUI_SITE = 'https://sienna-khaki-58053801.figma.site';
export const ATOMICAUI_ROOT = 'src/vendor/atomic-aui';
export const RELEASE_ROOT = 'public/atomicaui';
const HASH = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_TEXT = 2 * 1024 * 1024;
export const DEFAULT_PART_BASE64_BYTES = 2 * 1024 * 1024;
export const RELEASE_LAYOUT = 'archive-only';
const MAX_ARCHIVE = 128 * 1024 * 1024;
const LEGACY_KEYS = ['archive', 'breakingChanges', 'files', 'partBase64Bytes', 'schema', 'vendorSha256', 'version'];
const RELEASE_KEYS = [...LEGACY_KEYS, 'dependencies', 'layout'].sort();
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const RELEASE_RANGE = /^[~^]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const APP_RANGE = /^[~^]?v?(\d+)(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?(?:-([0-9A-Za-z.-]+))?$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
function partLimit(bytes) {
  if (!Number.isInteger(bytes) || bytes < 4 || bytes > MAX_TEXT || bytes % 4) {
    throw new Error('AtomicAUI part size must be a multiple of 4 bytes from 4 through 2 MiB.');
  }
  return bytes;
}
function encodeParts(bytes, name, output, limit) {
  const parts = [];
  const rawLimit = limit / 4 * 3;
  for (let offset = 0, number = 0; offset < bytes.length; offset += rawLimit, number++) {
    const chunk = bytes.subarray(offset, offset + rawLimit);
    const encoded = Buffer.from(chunk.toString('base64'));
    const path = `${name}.${String(number).padStart(3, '0')}`;
    parts.push({ path, bytes: encoded.length, sha256: sha(encoded), decodedBytes: chunk.length, decodedSha256: sha(chunk) });
    output.set(path, encoded);
  }
  return parts;
}

export function version(value) {
  if (!VERSION.test(value || '')) throw new Error('AtomicAUI version must be X.Y.Z.');
  return value;
}
export function compareVersions(a, b) {
  const [left, right] = [version(a), version(b)].map(value => value.split('.').map(Number));
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}
export function nextPatch(value) {
  const parts = version(value).split('.').map(Number);
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

function octal(number, width) {
  const value = number.toString(8);
  if (value.length > width - 1) throw new Error('AtomicAUI archive entry is too large.');
  return `${value.padStart(width - 1, '0')}\0`;
}
function tarPath(path) {
  sourcePath(path);
  const bytes = Buffer.byteLength(path);
  if (bytes <= 100) return [path, ''];
  const at = path.lastIndexOf('/');
  if (at < 0 || Buffer.byteLength(path.slice(at + 1)) > 100 || Buffer.byteLength(path.slice(0, at)) > 155) {
    throw new Error(`AtomicAUI archive path is too long: ${path}`);
  }
  return [path.slice(at + 1), path.slice(0, at)];
}

export function packArchive(files) {
  const blocks = [];
  for (const [path, bytes] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const [name, prefix] = tarPath(path);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write(octal(0o644, 8), 100, 8, 'ascii');
    header.write(octal(0, 8), 108, 8, 'ascii');
    header.write(octal(0, 8), 116, 8, 'ascii');
    header.write(octal(bytes.length, 12), 124, 12, 'ascii');
    header.write(octal(0, 12), 136, 12, 'ascii');
    header.fill(32, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    header.write(prefix, 345, 155, 'utf8');
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(octal(sum, 8), 148, 8, 'ascii');
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9, mtime: 0 });
}

export function unpackArchive(archive, expected) {
  if (!Buffer.isBuffer(archive) || archive.length > MAX_ARCHIVE) throw new Error('AtomicAUI archive exceeds the size limit.');
  const tar = gunzipSync(archive, { maxOutputLength: MAX_ARCHIVE });
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const checksum = Number.parseInt(header.toString('ascii', 148, 156).replace(/\0.*$/, '').trim(), 8);
    const copy = Buffer.from(header); copy.fill(32, 148, 156);
    if (!Number.isSafeInteger(checksum) || copy.reduce((sum, byte) => sum + byte, 0) !== checksum ||
        header.toString('ascii', 257, 263) !== 'ustar\0' || header.toString('ascii', 156, 157) !== '0') {
      throw new Error('AtomicAUI archive has an invalid tar entry.');
    }
    const field = (start, end) => header.toString('utf8', start, end).replace(/\0.*$/, '');
    const name = field(0, 100), prefix = field(345, 500);
    const path = sourcePath(prefix ? `${prefix}/${name}` : name);
    const size = Number.parseInt(field(124, 136).trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || !expected.has(path) || files.has(path) ||
        offset + 512 + size > tar.length) throw new Error(`AtomicAUI archive has an unexpected entry: ${path}`);
    const bytes = Buffer.from(tar.subarray(offset + 512, offset + 512 + size));
    const item = expected.get(path);
    if (bytes.length !== item.bytes || sha(bytes) !== item.sha256) throw new Error(`AtomicAUI archive file hash differs: ${path}`);
    files.set(path, bytes);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (files.size !== expected.size) throw new Error('AtomicAUI archive is missing files.');
  return files;
}

function packageOf(specifier) {
  if (/^[./#~]|^@\/|:/.test(specifier) || builtinModules.includes(specifier.split('/')[0])) return null;
  const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
  if (!PACKAGE_NAME.test(name)) throw new Error(`AtomicAUI imports an invalid package name: ${specifier}`);
  return name;
}

function runtimeImports(path, bytes) {
  let ast;
  try {
    ast = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), {
      sourceType: 'unambiguous', plugins: ['typescript', 'jsx'], createImportExpressions: true,
    });
  } catch (error) { throw new Error(`Cannot inspect AtomicAUI imports in ${path}: ${error.message}`); }
  const imports = [];
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type' &&
        (!node.specifiers.length || node.specifiers.some(item => item.importKind !== 'type'))) {
      imports.push(node.source.value);
    } else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
        node.source && node.exportKind !== 'type' &&
        (!node.specifiers?.length || node.specifiers.some(item => item.exportKind !== 'type'))) {
      imports.push(node.source.value);
    } else if (node.type === 'ImportExpression' && node.source.type === 'StringLiteral') {
      imports.push(node.source.value);
    } else if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' &&
        node.arguments.length === 1 && node.arguments[0].type === 'StringLiteral') {
      imports.push(node.arguments[0].value);
    } else if (node.type === 'TSImportEqualsDeclaration' && node.importKind !== 'type' &&
        node.moduleReference.type === 'TSExternalModuleReference') {
      imports.push(node.moduleReference.expression.value);
    }
    for (const [key, value] of Object.entries(node)) {
      if (!['comments', 'leadingComments', 'trailingComments', 'innerComments', 'loc', 'tokens'].includes(key)) visit(value);
    }
  };
  visit(ast.program);
  return imports;
}

export function releaseDependencies(kitPackage, files, requireReact = false) {
  if (!kitPackage) throw new Error('Kit package.json is missing.');
  const kit = parseJson(kitPackage, 'Kit package.json');
  const declared = { ...kit?.peerDependencies, ...kit?.devDependencies, ...kit?.dependencies };
  const names = new Set();
  if (requireReact) names.add('react');
  for (const [path, bytes] of files) {
    if (!SOURCE_FILE.test(path) || path.endsWith('.d.ts')) continue;
    for (const specifier of runtimeImports(path, bytes)) {
      const name = packageOf(specifier);
      if (name) names.add(name);
    }
  }
  const dependencies = {};
  for (const name of [...names].sort()) {
    if (typeof declared[name] !== 'string' || !RELEASE_RANGE.test(declared[name])) {
      if (requireReact && name === 'react') {
        throw new Error('AtomicAUI 7.1.5+ needs a react ^19.x.y range in kit package.json.');
      }
      throw new Error(`Kit package.json needs an X.Y.Z, ^X.Y.Z or ~X.Y.Z version for ${name}, which the library imports.`);
    }
    dependencies[name] = declared[name];
  }
  return dependencies;
}

function validateDependencies(dependencies) {
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies) || Object.keys(dependencies).length > 500 ||
      Object.entries(dependencies).some(([name, range]) => !PACKAGE_NAME.test(name) || typeof range !== 'string' || !RELEASE_RANGE.test(range))) {
    throw new Error('Invalid AtomicAUI release dependencies.');
  }
}

const floor = match => [match[1], match[2], match[3]].map(part => /^\d+$/.test(part || '') ? Number(part) : 0);
const line = match => match[1] === '0' ? `0.${match[2] ?? 'x'}` : match[1];

// The lowest React version, on an older major than the release range,
// that the release also runs on: VENDOR.json `compat`, { "react": "X.Y.Z" }.
// It lives there because installed copies of figma-cli refuse a manifest with
// a key they do not know. Absent means the release range alone decides.
export function releaseCompat(vendorBytes) {
  const compat = parseJson(vendorBytes, 'AtomicAUI VENDOR.json')?.compat;
  if (compat === undefined) return {};
  if (!compat || typeof compat !== 'object' || Array.isArray(compat) ||
      Object.entries(compat).some(([name, lowest]) => name !== 'react' || typeof lowest !== 'string' || !VERSION.test(lowest))) {
    throw new Error('Invalid AtomicAUI release compat.');
  }
  return compat;
}

export function mergeDependencies(pkg, dependencies = {}, compat = {}) {
  validateDependencies(dependencies);
  const changes = [];
  const order = (left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
  for (const [name, range] of Object.entries(dependencies)) {
    const want = RELEASE_RANGE.exec(range);
    const lowest = name === 'react' && Object.hasOwn(compat, 'react') ? VERSION.exec(compat.react) : null;
    const pins = DEPENDENCY_FIELDS.filter(key => typeof pkg[key]?.[name] === 'string').map(field => {
      const current = pkg[field][name], have = APP_RANGE.exec(current.trim());
      if (have && lowest && line(have) !== line(want) && line(have) === line(lowest)) {
        const compared = order(floor(have), floor(lowest));
        if (compared > 0 || (compared === 0 && !have[4])) return { field, current, floor: floor(have), compatible: true };
        throw new Error(`AtomicAUI runs on ${name} ${compat[name]} or later, but package.json ${field} pins ${current}, which allows an older version. ` +
          `Pin ${name} ^${compat[name]} there, then run this again. Nothing was changed.`);
      }
      if (!have || line(have) !== line(want)) {
        throw new Error(`AtomicAUI needs ${name} ${range}, but package.json ${field} pins ${current}, a different major version. Nothing was changed.`);
      }
      return { field, current, floor: floor(have) };
    });
    const installed = pins.find(pin => pin.field !== 'peerDependencies');
    if (installed) {
      if (installed.compatible) continue;
      if (order(installed.floor, floor(want)) >= 0) continue;
      pkg[installed.field][name] = range;
      changes.push({ name, from: installed.current, to: range });
      continue;
    }
    const peer = pins[0];
    const to = peer && (peer.compatible || order(peer.floor, floor(want)) > 0) ? peer.current : range;
    pkg.dependencies = { ...pkg.dependencies, [name]: to };
    changes.push({ name, from: null, to });
  }
  return changes;
}

export function buildRelease({ inventory, contents, kitPackage, version: releaseVersion, breakingChanges = [],
  partBase64Bytes = DEFAULT_PART_BASE64_BYTES }) {
  version(releaseVersion);
  validateBreakingChanges(breakingChanges);
  partLimit(partBase64Bytes);
  const vendorBytes = contents.get('VENDOR.json');
  if (!vendorBytes) throw new Error('Kit VENDOR.json is missing.');
  const vendor = vendorManifest(vendorBytes, ATOMICAUI_ROOT);
  const compat = releaseCompat(vendorBytes);
  const requireReact = compareVersions(releaseVersion, '7.1.5') >= 0;
  if (requireReact && (!compat.react?.startsWith('18.') || compareVersions(compat.react, '18.3.0') > 0)) {
    throw new Error('AtomicAUI 7.1.5+ needs VENDOR.json compat.react set to a React 18 version no higher than 18.3.0.');
  }
  if (inventory.size !== vendor.files.size + 1) throw new Error('Kit vendor tree has extra or missing files.');
  const files = new Map([['VENDOR.json', vendorBytes]]);
  for (const [path, item] of vendor.files) {
    const bytes = contents.get(path), actual = inventory.get(path);
    if (!bytes || !actual || actual.bytes !== item.bytes || actual.sha256 !== item.sha256 ||
        bytes.length !== item.bytes || sha(bytes) !== item.sha256) throw new Error(`Kit vendor differs from VENDOR.json: ${path}`);
    files.set(path, bytes);
  }
  const dependencies = releaseDependencies(kitPackage, [...files].filter(([path]) => path !== 'VENDOR.json'), requireReact);
  if (requireReact && !/^\^19\.\d+\.\d+$/.test(dependencies.react)) {
    throw new Error('AtomicAUI 7.1.5+ needs a react ^19.x.y range in kit package.json.');
  }
  const records = [...files].sort(([a], [b]) => a.localeCompare(b))
    .map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));
  const archive = packArchive(files);
  const base = `${RELEASE_ROOT}/${releaseVersion}`;
  const archiveOutput = new Map();
  const parts = encodeParts(archive, `atomicaui-${releaseVersion}.tar.gz.b64`, archiveOutput, partBase64Bytes);
  const output = new Map([...archiveOutput].map(([path, bytes]) => [`${base}/${path}`, bytes]));
  const manifest = { schema: 'figma-cli/atomicaui-release@1', version: releaseVersion, vendorSha256: sha(vendorBytes),
    layout: RELEASE_LAYOUT, partBase64Bytes, files: records,
    archive: { bytes: archive.length, sha256: sha(archive), parts }, breakingChanges, dependencies };
  const manifestBytes = json(manifest);
  const latest = { schema: 'figma-cli/atomicaui-latest@1', version: releaseVersion,
    manifest: `${releaseVersion}/manifest.json`, manifestSha256: sha(manifestBytes) };
  output.set(`${base}/manifest.json`, manifestBytes);
  output.set(`${base}/manifest.sha256`, Buffer.from(`${sha(manifestBytes)}\n`));
  output.set(`${RELEASE_ROOT}/latest.json`, json(latest));
  for (const [path, bytes] of output) {
    if (bytes.length > MAX_TEXT || (path !== `${base}/manifest.json` && path !== `${base}/manifest.sha256` &&
        path !== `${RELEASE_ROOT}/latest.json` && bytes.length > partBase64Bytes)) {
      throw new Error(`Make release file exceeds the configured part size: ${path}`);
    }
  }
  return { output, manifest, latest, archive };
}

function parseJson(bytes, what) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error(`${what} is not valid UTF-8 JSON.`); }
}
function validateManifest(bytes, expectedHash, expectedVersion) {
  if (!HASH.test(expectedHash || '') || sha(bytes) !== expectedHash) throw new Error('AtomicAUI manifest SHA-256 differs.');
  const manifest = parseJson(bytes, 'AtomicAUI manifest');
  const keys = JSON.stringify(Object.keys(manifest || {}).sort());
  const legacy = keys === JSON.stringify(LEGACY_KEYS);
  if (manifest?.schema !== 'figma-cli/atomicaui-release@1' || version(manifest.version) !== expectedVersion ||
      !(legacy || (keys === JSON.stringify(RELEASE_KEYS) && manifest.layout === RELEASE_LAYOUT)) ||
      !Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 10000 ||
      !Array.isArray(manifest.archive?.parts) || manifest.archive.parts.length < 1 ||
      !HASH.test(manifest.archive.sha256 || '') || !Number.isSafeInteger(manifest.archive.bytes) ||
      !HASH.test(manifest.vendorSha256 || '') || !Array.isArray(manifest.breakingChanges)) throw new Error('Invalid AtomicAUI release manifest.');
  partLimit(manifest.partBase64Bytes);
  if (!legacy) validateDependencies(manifest.dependencies);
  const files = new Map(), folded = new Set();
  for (const item of manifest.files) {
    const path = sourcePath(item.path);
    if (!HASH.test(item.sha256 || '') || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || folded.has(path.toLowerCase())) {
      throw new Error(`Invalid AtomicAUI release file: ${path}`);
    }
    if (legacy && item.bytes > manifest.partBase64Bytes && (!Array.isArray(item.parts) || !item.parts.length)) {
      throw new Error(`Large AtomicAUI source is missing parts: ${path}`);
    }
    if ((!legacy || item.bytes <= manifest.partBase64Bytes) && item.parts != null) {
      throw new Error(`Small AtomicAUI source has unexpected parts: ${path}`);
    }
    folded.add(path.toLowerCase()); files.set(path, item);
  }
  if (!files.has('VENDOR.json') || files.get('VENDOR.json').sha256 !== manifest.vendorSha256) throw new Error('AtomicAUI vendor manifest is missing.');
  validateBreakingChanges(manifest.breakingChanges);
  const seen = new Set();
  const validateParts = (parts, prefix, label, totalBytes) => {
    if (!Array.isArray(parts) || !parts.length || parts.length > 10000) throw new Error(`Invalid AtomicAUI ${label} parts.`);
    let decodedBytes = 0;
    for (const [number, part] of parts.entries()) {
      const path = sourcePath(part?.path);
      if (path !== `${prefix}${String(number).padStart(3, '0')}` || seen.has(path) ||
          !HASH.test(part.sha256 || '') || !HASH.test(part.decodedSha256 || '') ||
          !Number.isSafeInteger(part.bytes) || part.bytes < 4 || part.bytes > manifest.partBase64Bytes || part.bytes % 4 ||
          !Number.isSafeInteger(part.decodedBytes) || part.decodedBytes < 1 ||
          part.decodedBytes > manifest.partBase64Bytes / 4 * 3) throw new Error(`Invalid AtomicAUI ${label} part.`);
      seen.add(path); decodedBytes += part.decodedBytes;
    }
    if (decodedBytes !== totalBytes) throw new Error(`AtomicAUI ${label} part sizes differ.`);
  };
  validateParts(manifest.archive.parts, `atomicaui-${expectedVersion}.tar.gz.b64.`, 'archive', manifest.archive.bytes);
  for (const item of manifest.files) if (item.parts) {
    validateParts(item.parts, `file-parts/${sha(Buffer.from(item.path))}/part.b64.`, `source ${item.path}`, item.bytes);
  }
  return { manifest, files, legacy };
}

function validateBreakingChanges(notes) {
  if (!Array.isArray(notes) || notes.length > 100) throw new Error('AtomicAUI breaking changes must be an array of at most 100 notes.');
  for (const item of notes) {
    if (!item || typeof item.note !== 'string' || !item.note.trim() || item.note.length > 2000 ||
        !Array.isArray(item.fixes) || !item.fixes.length || item.fixes.length > 100) {
      throw new Error('Each AtomicAUI breaking note needs one or more app fixes.');
    }
    for (const fix of item.fixes) {
      const path = sourcePath(fix?.path);
      if (!(path.startsWith('src/') || path === 'package.json') || path.startsWith(`${ATOMICAUI_ROOT}/`) ||
          typeof fix.find !== 'string' || !fix.find || typeof fix.replace !== 'string' ||
          fix.find.length > 10000 || fix.replace.length > 10000) {
        throw new Error(`Invalid AtomicAUI breaking-change fix: ${path}`);
      }
    }
  }
}

export async function planBreakingFixes(manifest, readSource) {
  validateBreakingChanges(manifest.breakingChanges);
  const files = new Map();
  for (const item of manifest.breakingChanges) for (const fix of item.fixes) {
    let entry = files.get(fix.path);
    if (!entry) {
      const original = await readSource(fix.path);
      if (typeof original !== 'string') throw new Error(`Breaking-change fix target is missing: ${fix.path}`);
      entry = { original, content: original };
      files.set(fix.path, entry);
    }
    const at = entry.content.indexOf(fix.find);
    if (at < 0 || entry.content.indexOf(fix.find, at + fix.find.length) >= 0) {
      throw new Error(`Breaking-change fix needs exactly one match in ${fix.path}.`);
    }
    entry.content = entry.content.slice(0, at) + fix.replace + entry.content.slice(at + fix.find.length);
  }
  return files;
}

export async function getBytes(url, { fetchImpl = fetch, allowHttp = false } = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) throw new Error('AtomicAUI download requires HTTPS.');
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('AtomicAUI URL cannot carry credentials or query parameters.');
  const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit' });
  if (response.status !== 200 || /(?:^|;)\s*text\/html\b/i.test(response.headers.get('content-type') || '')) {
    throw new Error(`AtomicAUI download refused HTTP ${response.status} ${response.headers.get('content-type') || ''}: ${parsed.pathname}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_TEXT) throw new Error(`AtomicAUI download exceeds 2 MiB: ${parsed.pathname}`);
  return bytes;
}

export async function latestRelease({ site = ATOMICAUI_SITE, fetchImpl, allowHttp = false } = {}) {
  const bytes = await getBytes(`${site}/atomicaui/latest.json`, { fetchImpl, allowHttp });
  const latest = parseJson(bytes, 'AtomicAUI latest pointer');
  if (latest?.schema !== 'figma-cli/atomicaui-latest@1' || version(latest.version) !== latest.version ||
      latest.manifest !== `${latest.version}/manifest.json` || !HASH.test(latest.manifestSha256 || '')) {
    throw new Error('Invalid AtomicAUI latest pointer.');
  }
  return latest;
}

export async function downloadRelease({ site = ATOMICAUI_SITE, version: pinned, fetchImpl, allowHttp = false } = {}) {
  const opts = { fetchImpl, allowHttp };
  let selected, expectedHash;
  if (pinned) {
    selected = version(pinned);
    const hashBytes = await getBytes(`${site}/atomicaui/${selected}/manifest.sha256`, opts);
    expectedHash = hashBytes.toString('ascii').trim();
  } else {
    const latest = await latestRelease({ site, ...opts });
    selected = latest.version; expectedHash = latest.manifestSha256;
  }
  const base = `${site}/atomicaui/${selected}`;
  const encodedPath = path => path.split('/').map(encodeURIComponent).join('/');
  const { manifest, files: expected, legacy } = validateManifest(await getBytes(`${base}/manifest.json`, opts), expectedHash, selected);
  const fetchParts = async (parts, label) => {
    const chunks = [];
    for (const part of parts) {
      const encoded = await getBytes(`${base}/${encodedPath(part.path)}`, opts);
      if (encoded.length !== part.bytes || sha(encoded) !== part.sha256 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded.toString('ascii'))) {
        throw new Error(`AtomicAUI ${label} part differs: ${part.path}`);
      }
      const chunk = Buffer.from(encoded.toString('ascii'), 'base64');
      if (chunk.toString('base64') !== encoded.toString('ascii') || chunk.length !== part.decodedBytes || sha(chunk) !== part.decodedSha256) {
        throw new Error(`AtomicAUI decoded part differs: ${part.path}`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
  const archive = await fetchParts(manifest.archive.parts, 'archive');
  if (archive.length !== manifest.archive.bytes || sha(archive) !== manifest.archive.sha256) throw new Error('AtomicAUI archive SHA-256 differs.');
  const files = unpackArchive(archive, expected);
  if (legacy) {
    for (const item of manifest.files) {
      const served = item.parts ? await fetchParts(item.parts, 'source') :
        await getBytes(`${base}/files/${encodedPath(item.path)}`, opts);
      if (served.length !== item.bytes || sha(served) !== item.sha256 || !served.equals(files.get(item.path))) {
        throw new Error(`AtomicAUI source file differs: ${item.path}`);
      }
    }
  }
  const vendor = vendorManifest(files.get('VENDOR.json'), ATOMICAUI_ROOT);
  if (vendor.files.size !== files.size - 1) throw new Error('AtomicAUI VENDOR.json file count differs.');
  for (const [path, item] of vendor.files) if (!files.has(path) || files.get(path).length !== item.bytes || sha(files.get(path)) !== item.sha256) {
    throw new Error(`AtomicAUI VENDOR.json differs: ${path}`);
  }
  return { manifest, manifestSha256: expectedHash, files, site };
}

export { vendorEdits } from './make-vendor-lock.js';

export function installedStatus(root) {
  const files = localFiles(root);
  if (!files.size) return { installed: false, version: null, localEdits: [] };
  const manifestBytes = files.get('VENDOR.json');
  if (!manifestBytes) return { installed: true, version: null, localEdits: ['VENDOR.json missing'] };
  const inventory = new Map([...files].map(([path, bytes]) => [path, { sha256: sha(bytes), bytes: bytes.length }]));
  const vendor = vendorManifest(manifestBytes, ATOMICAUI_ROOT);
  const metadata = parseJson(manifestBytes, 'AtomicAUI VENDOR.json');
  return { installed: true, version: metadata.atomicauiRelease?.version || null,
    manifestSha256: metadata.atomicauiRelease?.manifestSha256 || null, localEdits: vendorEdits(inventory, vendor.files), files: vendor.files };
}

export function changeReport(before, release) {
  const previous = before.files || new Map();
  const next = new Map(release.manifest.files.filter(item => item.path !== 'VENDOR.json').map(item => [item.path, item]));
  const added = [], changed = [], removed = [];
  for (const [path, item] of next) {
    if (!previous.has(path)) added.push(path);
    else if (previous.get(path).sha256 !== item.sha256) changed.push(path);
  }
  for (const path of previous.keys()) if (!next.has(path)) removed.push(path);
  return { from: before.version, to: release.manifest.version, added, changed, removed,
    breakingChanges: release.manifest.breakingChanges };
}

export function installRelease(directory, release) {
  const target = resolve(directory, ATOMICAUI_ROOT);
  const before = installedStatus(target);
  if (before.localEdits.length) throw new Error(`Local AtomicAUI edits refuse install: ${before.localEdits.join(', ')}`);
  const report = changeReport(before, release);
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), '.atomicaui-stage-'));
  let backup = null;
  try {
    for (const [path, bytes] of release.files) {
      if (path === 'VENDOR.json') continue;
      const destination = join(staging, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes, { flag: 'wx' });
    }
    const vendor = parseJson(release.files.get('VENDOR.json'), 'AtomicAUI VENDOR.json');
    vendor.atomicauiRelease = { version: release.manifest.version, manifestSha256: release.manifestSha256, site: release.site };
    writeFileSync(join(staging, 'VENDOR.json'), json(vendor), { flag: 'wx' });
    const staged = installedStatus(staging);
    if (staged.localEdits.length || staged.version !== release.manifest.version) throw new Error('Staged AtomicAUI vendor failed verification.');
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) {
      backup = `${target}.backup-${process.pid}-${Date.now()}`;
      renameSync(target, backup);
    }
    try { renameSync(staging, target); }
    catch (error) { if (backup) renameSync(backup, target); throw error; }
    if (backup) rmSync(backup, { recursive: true, force: true });
    return report;
  } finally { if (existsSync(staging)) rmSync(staging, { recursive: true, force: true }); }
}
