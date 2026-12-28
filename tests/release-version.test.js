import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const json = path => JSON.parse(read(path));

// A release changes the version in all of these places by hand.
test('every place that names the release version names the same one', () => {
  const { version } = json('package.json');
  const lock = json('package-lock.json');
  const plugin = json('.claude-plugin/marketplace.json').plugins.find(({ name }) => name === 'figma-cli');
  const tags = [...read('README.md').matchAll(/\/archive\/refs\/tags\/v(\S+?)\.(?:tar\.gz|zip)/g)].map(([, tag]) => tag);
  assert.ok(tags.length, 'README.md has no install line with a tag archive');
  assert.deepEqual({
    'package-lock.json': lock.version,
    'package-lock.json root package': lock.packages[''].version,
    '.claude-plugin/plugin.json': json('.claude-plugin/plugin.json').version,
    '.claude-plugin/marketplace.json': plugin?.version,
    'README.md': [...new Set(tags)].join(', '),
  }, {
    'package-lock.json': version,
    'package-lock.json root package': version,
    '.claude-plugin/plugin.json': version,
    '.claude-plugin/marketplace.json': version,
    'README.md': version,
  });
});
