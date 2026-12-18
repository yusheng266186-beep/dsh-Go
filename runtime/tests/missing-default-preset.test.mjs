// Upgrades can remove the saved preset. Only implicit selection falls back to the host
// default. Keep the stored preference and explicit lookup errors intact.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const modules = join(resolve(process.env.DSH_PREFIX), 'node_modules/@deepseek-ai');
const { boot } = await import(pathToFileURL(join(modules, 'dsh-app-boot/lib/index.js')));

async function fixture(t, selectedDefault) {
  const folder = await mkdtemp(join(tmpdir(), 'missing-default-preset-'));
  const main = join(folder, 'main.json');
  let ctx;
  t.after(async () => {
    await ctx?.fiber.dispose();
    await rm(folder, { recursive: true, force: true });
  });
  const plugin = (id, name, config = {}) => ({
    id, name: pathToFileURL(join(modules, name, 'lib/index.js')).href, config,
  });
  await writeFile(main, JSON.stringify([
    plugin('data', 'dsh-session-data-persisted'),
    plugin('agents', 'dsh-agent'),
    plugin('projections', 'dsh-session-projection'),
    plugin('presets', 'dsh-agent-preset-registry', { default: 'standard', selectedDefault }),
  ]));
  ctx = await boot('dsh', main);
  return ctx.agentPresets;
}

test('a removed saved default uses the host default and retains the saved setting', async t => {
  const presets = await fixture(t, 'unrestricted');
  await presets.register({ id: 'standard', plugins: [] });

  assert.equal(presets.config.selectedDefault.get(), 'unrestricted');
  assert.deepEqual(await presets.resolve(), { id: 'standard' });
  assert.deepEqual((await presets.remoteExportList()).presets, [{ id: 'standard', isDefault: true }]);
  assert.equal(presets.config.selectedDefault.get(), 'unrestricted');
  await assert.rejects(presets.resolve('unrestricted'), { code: 'agent-preset/not-found' });
});

test('a registered selection continues to override the host default', async t => {
  const presets = await fixture(t, 'custom');
  await presets.register({ id: 'standard', plugins: [] });
  const remove = await presets.register({ id: 'custom', plugins: [] });

  assert.deepEqual(await presets.resolve(), { id: 'custom' });
  await remove();
  assert.deepEqual(await presets.resolve(), { id: 'standard' });
});
