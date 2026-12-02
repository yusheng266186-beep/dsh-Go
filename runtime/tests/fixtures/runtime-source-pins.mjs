// Resolve reviewed source identities using the selected engine version and
// target's actual patch order, including the rc.1 OHOS patch variants.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const patches = JSON.parse(readFileSync(new URL('../../patches/pins.json', import.meta.url)));
const bindings = JSON.parse(readFileSync(new URL('./companion-task-source-pins.json', import.meta.url)));
const order = readFileSync(new URL('../../patches/series', import.meta.url), 'utf8')
  .split('\n').filter(line => line && !line.startsWith('#'));

export function runtimeSourceHash(file, { through, target = process.env.COMPANION_TASK_TARGET ?? 'android', fallback } = {}) {
  const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
  const version = prefix
    ? JSON.parse(readFileSync(resolve(prefix, 'node_modules/@deepseek-ai/dsh/package.json'))).version
    : bindings.baseVersion;
  const binding = version === bindings.baseVersion ? bindings : bindings.versions[version];
  assert(binding, 'reviewed source version: ' + version);
  const active = new Set(patches.targetSets[target]);
  let end = through;
  if (end && !active.has(end)) end = 'ohos-rc1-' + end.replace(/^z+-/, '');
  if (end) assert(active.has(end), 'selected source checkpoint: ' + through);
  const name = file.replace(/^node_modules\//, '');
  let expected = binding.targets[target]?.[name] ?? binding.model_sources[target]?.[name]?.sha256
    ?? (version === bindings.baseVersion ? fallback : undefined);
  for (const patch of order) {
    if (!active.has(patch)) continue;
    expected = patches.patches[patch][version]?.[file]?.after ?? expected;
    if (patch === end) break;
  }
  assert(expected, 'pinned runtime file: ' + file);
  return expected;
}

export async function runtimeErrorGlobals() {
  const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
  if (!prefix) return {}; // Existing standalone rc.1 slices contain their error base.
  const modules = resolve(prefix, 'node_modules');
  const { version } = JSON.parse(readFileSync(resolve(modules, '@deepseek-ai/dsh/package.json')));
  if (version === bindings.baseVersion) return {};
  const file = 'node_modules/@deepseek-ai/dsh-error/lib/index.js';
  const entry = resolve(prefix, file);
  assert.equal(createHash('sha256').update(readFileSync(entry)).digest('hex'), runtimeSourceHash(file));
  const { HarnessError } = await import(pathToFileURL(entry).href);
  return { HarnessError, HarnessError$1: HarnessError };
}
