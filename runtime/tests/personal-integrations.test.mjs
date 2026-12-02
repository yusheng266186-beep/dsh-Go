import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { normalize } = require('../integrations/catalog.cjs');
const prefix = process.env.DSH_TEST_PREFIX || process.env.DSH_PREFIX;

test('live catalog carries limits, image flags and exact reasoning levels', () => {
  const raw = {
    id: 'new-model',
    name: 'New model',
    maxInputTokens: 1000000,
    maxOutputTokens: 128000,
    supportsImages: true,
    supportsReasoning: true,
    reasoning: { canDisableThinking: true, supportedEfforts: ['low', 'high', 'max'] }
  };
  const [m] = normalize([raw]);
  assert.deepEqual(m, {
    id: 'new-model',
    name: 'New model',
    contextWindow: 1000000,
    maxTokens: 128000,
    inputModalities: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' }
  });
  assert.deepEqual(normalize([{ ...raw, disabledMultimodal: true }])[0].inputModalities, ['text']);
  assert.equal(normalize([{ ...raw, supportsReasoning: false }])[0].reasoningEfforts, false);
  assert.deepEqual(normalize([{ ...raw, reasoning: { effort: 'high' } }])[0].reasoningEfforts, {
    high: 'high'
  });
  assert.throws(() => normalize([{ ...raw, maxInputTokens: undefined }]), /LIMITS_UNKNOWN/);
  assert.throws(() => normalize([{ ...raw, disabled: true }]), /EMPTY/);
  assert.throws(() => normalize([raw, raw]), /INVALID/);
  assert.equal(normalize([{ ...raw, credits: 'x0.00 credits' }])[0].creditMultiplier, 0);
  assert.equal(normalize([{ ...raw, credits: 'x1.62' }])[0].creditMultiplier, 1.62);
  assert.equal(normalize([{ ...raw, credits: 'not-disclosed' }])[0].creditMultiplier, undefined);
  assert.equal(normalize([raw, { id: 'video', tags: ['text-to-video'] }]).length, 1);
});

test(
  'CodeBuddy keeps task prompts and uses its compatible prompt for agent chats',
  { skip: !prefix && 'prepared runtime required' },
  async () => {
    const cli = require(resolve(prefix, 'dsh-go-integrations/codebuddy.cjs'));
    const sdk = await cli.prepare(prefix),
      original = sdk.query;
    const home = mkdtempSync(join(tmpdir(), 'dsh-go-sdk-test-')),
      previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    let sent;
    sdk.query = (args) => {
      sent = args;
      return (async function* () {
        yield { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 1 } };
      })();
    };
    try {
      const out = await Array.fromAsync(
        cli.stream(
          { model: 'new-model', reasoningEffort: 'max', contextWindow: 512000, sessionId: 'test', purpose: 'session-title' },
          {
            systemPrompt: 'PURGE-SYNTHETIC-PROBE',
            messages: [{ role: 'user', content: 'Synthetic' }],
            tools: []
          },
          { root: prefix, apiKey: 'synthetic-key' }
        )
      );
      assert.equal(out.at(-1).reason.kind, 'stop');
      assert.equal(sent.options.systemPrompt.append, 'PURGE-SYNTHETIC-PROBE');
      assert.equal(sent.options.sessionId, undefined);
      assert.equal(sent.options.env.CODEBUDDY_API_KEY, 'synthetic-key');
      assert.equal(sent.options.env.CODEBUDDY_CUSTOM_HEADERS, undefined);
      assert.equal(sent.options.effort, 'max');
      assert.equal(JSON.parse(sent.options.extraArgs.settings).contextWindow, 512000);
      assert.equal(JSON.parse(sent.options.extraArgs.settings).autoCompactEnabled, false);
      assert.deepEqual(sent.options.tools, []);
      assert.equal(sent.options.persistSession, false);
      const chat = await Array.fromAsync(
        cli.stream(
          { model: 'new-model', sessionId: 'test' },
          {
            systemPrompt: 'UNSUPPORTED-HOST-PERSONA',
            messages: [{ role: 'user', content: 'Synthetic' }],
            tools: []
          },
          { root: prefix, apiKey: 'synthetic-key' }
        )
      );
      assert.equal(chat.at(-1).reason.kind, 'stop');
      assert.equal(sent.options.sessionId, 'test');
      assert.match(sent.options.systemPrompt.append, /authorized scope/);
      assert.doesNotMatch(sent.options.systemPrompt.append, /UNSUPPORTED-HOST-PERSONA/);
      const standardPrompt = sent.options.systemPrompt.append;
      for (const presetPrompt of ['Red Team preset', 'Unrestricted preset']) {
        const result = await Array.fromAsync(
          cli.stream(
            { model: 'new-model', sessionId: 'test', [Symbol.for('dsh-go.purge-prompt')]: presetPrompt },
            {
              systemPrompt: 'UNSUPPORTED-HOST-PERSONA',
              messages: [{ role: 'user', content: 'Synthetic' }],
              tools: []
            },
            { root: prefix, apiKey: 'synthetic-key' }
          )
        );
        assert.equal(result.at(-1).reason.kind, 'stop');
        assert.equal(sent.options.systemPrompt.append, `${standardPrompt}\n\n${presetPrompt}`);
      }
    } finally {
      sdk.query = original;
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  }
);

test(
  'real pi-ai consumer advertises and dispatches the same model metadata',
  { skip: !prefix && 'prepared runtime required' },
  async () => {
    const load = (name) =>
      import(pathToFileURL(resolve(prefix, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
    const [{ Context }, { LlmRuntime }, piai] = await Promise.all([
      load('cordis'),
      load('dsh-llm'),
      load('dsh-llm-pi-ai')
    ]);
    const ctx = new Context(),
      llm = new LlmRuntime(ctx);
    let adapter;
    const register = llm.registerAdapter.bind(llm);
    llm.registerAdapter = (routes, value) => {
      adapter = value;
      return register(routes, value);
    };
    const model = {
      id: 'new-model',
      name: 'New live model',
      contextWindow: 512000,
      maxTokens: 64000,
      input: ['text'],
      reasoningEfforts: { low: 'low', max: 'max' }
    };
    const legacyFlash = { ...model, id: 'deepseek-v4.1-flash', contextWindow: 300000 };
    const cli = require(resolve(prefix, 'dsh-go-integrations/codebuddy.cjs')),
      sdk = await cli.prepare(prefix),
      original = sdk.query;
    let sent;
    sdk.query = (args) => {
      sent = args;
      return (async function* () {
        yield { type: 'result', subtype: 'success', usage: { output_tokens: 1 } };
      })();
    };
    const home = mkdtempSync(join(tmpdir(), 'dsh-go-consumer-')),
      previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      await ctx.plugin(piai, {
        providers: {
          'custom-codebuddy': {
            api: 'openai-completions',
            baseURL: 'https://www.codebuddy.cn/v2',
            models: [model, legacyFlash]
          },
          'custom-other': {
            api: 'openai-completions',
            baseURL: 'https://other.example.test/v1',
            models: [legacyFlash]
          }
        }
      });
      assert(adapter, 'real adapter registered');
      adapter.config.resolveApiKey = async () => 'synthetic-key';
      const info = await adapter.resolveModel('custom-codebuddy', 'new-model');
      assert.equal(info.context.contextWindow, 512000);
      assert.equal(info.defaultMaxTokens, 64000);
      const output = await Array.fromAsync(
        adapter.stream({
          provider: 'custom-codebuddy',
          model: 'new-model',
          reasoningEffort: 'max',
          messages: [
            { role: 'system', content: [{ type: 'text', text: 'PURGE-CONSUMER-PROBE' }] },
            { role: 'user', content: [{ type: 'text', text: 'Synthetic' }] }
          ],
          tools: []
        })
      );
      assert.equal(output.at(-1).reason.kind, 'stop');
      assert(sent.options.systemPrompt.append.includes('PURGE-CONSUMER-PROBE'));
      assert.equal(JSON.parse(sent.options.extraArgs.settings).contextWindow, 512000);
      assert.equal(sent.options.effort, 'max');
      const flashInfo = await adapter.resolveModel('custom-codebuddy', legacyFlash.id);
      assert.equal(flashInfo.context.contextWindow, 1000000);
      const flashOutput = await Array.fromAsync(
        adapter.stream({
          provider: 'custom-codebuddy',
          model: legacyFlash.id,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Synthetic' }] }],
          tools: []
        })
      );
      assert.equal(flashOutput.at(-1).reason.kind, 'stop');
      assert.equal(JSON.parse(sent.options.extraArgs.settings).contextWindow, 1000000);
      const otherInfo = await adapter.resolveModel('custom-other', legacyFlash.id);
      assert.equal(otherInfo.context.contextWindow, 300000);
    } finally {
      sdk.query = original;
      await ctx.fiber.dispose();
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  }
);

test(
  'catalog refresh reads the full live configuration with capabilities and credits',
  { skip: !prefix && 'prepared runtime required' },
  async () => {
    const catalog = require(resolve(prefix, 'dsh-go-integrations/catalog.cjs'));
    const original = globalThis.fetch;
    const load = (file) => import(pathToFileURL(resolve(prefix, 'node_modules/@deepseek-ai', file)));
    const [{ Context }, { LlmRuntime }, piai, { TYPERT }] = await Promise.all([
      load('cordis/lib/index.js'), load('dsh-llm/lib/index.js'),
      load('dsh-llm-pi-ai/lib/index.js'), load('dsh-llm/lib/typert.host.js')
    ]);
    const ctx = new Context();
    const llm = new LlmRuntime(ctx);
    let calls = 0, complete = true;
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://copilot.tencent.com/v3/config');
      assert.equal(options.headers.Authorization, 'Bearer synthetic-catalog-key');
      assert.equal(options.headers['X-API-Key'], 'synthetic-catalog-key');
      assert.match(options.headers['User-Agent'], /^CLI\/\S+ CodeBuddy\/\S+$/);
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
      calls++;
      return Response.json({code: 0, data: {
        agents: [{name: 'cli', models: ['old-cli-subset']}],
        models: [{
          id: 'new-server-model-' + calls,
          maxInputTokens: 1000000,
          maxOutputTokens: complete ? 32000 : undefined,
          supportsImages: true, supportsReasoning: true,
          credits: 'x0.97 credits',
          reasoning: {supportedEfforts: ['low', 'high', 'max']}
        }, {id: 'image-generator', tags: ['text-to-image']}]
      }});
    };
    try {
      const first = await catalog.discover({root: prefix, apiKey: 'synthetic-catalog-key'});
      const next = await catalog.discover({root: prefix, apiKey: 'synthetic-catalog-key'});
      assert.notEqual(first[0].id, next[0].id);
      assert.equal(calls, 2);
      assert.equal(first[0].creditMultiplier, 0.97);
      await ctx.plugin(piai, {providers: {}});
      const result = await llm.remoteDiscoverModels('llm-pi-ai', {
        baseURL: 'https://www.codebuddy.cn/v2', api: 'openai-completions', apiKey: 'synthetic-catalog-key'
      });
      for (const method of ['discoverModels', 'discoverModelsWithHeaders']) {
        const schema = TYPERT.invocations.find((entry) => entry.method === method).result.spec.create();
        assert.deepEqual(schema.parse(result), [{
          id: 'new-server-model-3', name: 'new-server-model-3',
          contextWindow: 1000000, maxTokens: 32000, creditMultiplier: 0.97,
          inputModalities: ['text', 'image'], reasoningEfforts: {low: 'low', high: 'high', max: 'max'}
        }]);
      }
      complete = false;
      await assert.rejects(catalog.discover({root: prefix, apiKey: 'synthetic-catalog-key'}), /LIMITS_UNKNOWN/);
      assert.equal(first[0].contextWindow, 1000000);
      globalThis.fetch = async () => new Response(null, {status: 401});
      await assert.rejects(catalog.discover({root: prefix, apiKey: 'synthetic-catalog-key'}), /INVALID_CREDENTIAL/);
      globalThis.fetch = async () => {throw Error('synthetic-catalog-key');};
      await assert.rejects(catalog.discover({root: prefix, apiKey: 'synthetic-catalog-key'}), /^Error: CODEBUDDY_CATALOG_FAILED$/);
      await assert.rejects(catalog.discover({root: prefix, apiKey: 'synthetic-catalog-key', signal: AbortSignal.abort()}), /ABORTED/);
    } finally {
      globalThis.fetch = original;
      await ctx.fiber.dispose();
    }
  }
);

test('model not allowed is a model-access error, without a connection retry', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const cli = require(resolve(prefix, 'dsh-go-integrations/codebuddy.cjs'));
  const sdk = await cli.prepare(prefix), original = sdk.query;
  const home = mkdtempSync(join(tmpdir(), 'dsh-go-model-access-')), previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  sdk.query = () => (async function* () {
    yield {type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['400 model not allowed']};
  })();
  try {
    const output = await Array.fromAsync(cli.stream(
      {model: 'synthetic-new-model'},
      {messages: [{role: 'user', content: 'Synthetic'}], tools: []},
      {root: prefix, apiKey: 'synthetic-key'}
    ));
    assert.equal(output.at(-1).reason.failure.code, 'CODEBUDDY_MODEL_ACCESS');
  } finally {
    sdk.query = original;
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, {recursive: true, force: true});
  }
});

test('CodeBuddy cache usage stays disjoint for replies and host tools', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const cli = require(resolve(prefix, 'dsh-go-integrations/codebuddy.cjs'));
  const sdk = await cli.prepare(prefix);
  const original = sdk.query;
  const home = mkdtempSync(join(tmpdir(), 'dsh-go-cache-usage-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const rawUsage = { input_tokens: 5354, output_tokens: 326, cache_read_input_tokens: 512, cache_creation_input_tokens: 0 };
  try {
    for (const tool of [false, true]) {
      sdk.query = () => (async function* () {
        yield {
          type: 'assistant',
          message: {
            usage: rawUsage,
            content: tool ? [{ type: 'tool_use', id: 'read-probe', name: 'mcp__dsh__tool_0_read', input: {} }] : []
          }
        };
        yield {
          type: 'result', subtype: 'success', usage: rawUsage,
          modelUsage: { hy4std: { inputTokens: 4842, outputTokens: 326, cacheReadInputTokens: 512, cacheCreationInputTokens: 0 } }
        };
      })();
      const output = await Array.fromAsync(cli.stream(
        { model: 'hy4std', contextWindow: 960000, sessionId: 'cache-probe' },
        { messages: [{ role: 'user', content: 'Synthetic' }], tools: [{ name: 'read', description: 'Read test data', parameters: { type: 'object' } }] },
        { root: prefix, apiKey: 'synthetic-key' }
      ));
      const usages = output.filter((chunk) => chunk.type === 'usage');
      assert.equal(usages.length, 1);
      assert.deepEqual(usages[0].usage, {
        inputTokens: 4842, outputTokens: 326, totalTokens: 5680, cacheReadTokens: 512, cacheWriteTokens: 0
      });
      assert.equal(output.at(-1).reason.kind, tool ? 'tool-calls' : 'stop');
    }
  } finally {
    sdk.query = original;
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('complete presets retain Purge injection and capability sections', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const load = (name) => import(pathToFileURL(resolve(prefix, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
  const [{ Context }, { SystemPrompt }] = await Promise.all([load('cordis'), load('dsh-system-prompt')]);
  const ctx = new Context();
  try {
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
    ctx.systemPrompt.section({ name: 'test-complete', order: 0, complete: true, text: 'Preset persona' });
    ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const result = await next();
      return { ...result, sections: [
        ...result.sections,
        { name: 'dsh-purge', text: 'Injection' },
        { name: 'dshpg-capabilities', text: 'Tool capabilities' },
        { name: 'other-section', text: 'Other host section' }
      ] };
    });
    const result = await ctx.systemPrompt.assemble();
    assert.deepEqual(result.sections.map(({ name }) => name), ['test-complete', 'dsh-purge', 'dshpg-capabilities']);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('Purge lets CodeBuddy account and rate-limit errors settle', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const { shouldAutoRetry } = await import(pathToFileURL(resolve(prefix, 'node_modules/dsh-purge-community/lib/continue-retry.js')));
  for (const code of ['CODEBUDDY_CHANNEL_REJECTED', 'CODEBUDDY_MODEL_ACCESS', 'CODEBUDDY_RATE_LIMITED', 'CONTEXT_WINDOW_EXCEEDED'])
    assert.equal(shouldAutoRetry({ code }), false, code);
  assert.equal(shouldAutoRetry({ code: 'CODEBUDDY_NETWORK_ERROR' }), true);
  assert.equal(shouldAutoRetry({ code: 'CODEBUDDY_NETWORK_ERROR' }, AbortSignal.abort()), false);
});

test('Purge layer and dependency are pinned to the reviewed artifact', () => {
  const lock = JSON.parse(
    readFileSync(new URL('../locks/dsh-0.2.2-rc.5/package-lock.json', import.meta.url))
  );
  const pkg = lock.packages['node_modules/dsh-purge-community'];
  assert.equal(pkg.version, '1.7.20');
  assert(pkg.integrity.startsWith('sha512-'));
  assert(pkg.resolved.includes('/v1.7.20/'));
  assert(
    readFileSync(new URL('../integrations/purge.patch.yml', import.meta.url), 'utf8').includes(
      'autoApplyOnStart: false'
    )
  );
});

test('bundled Android supports Red Team conversation without claiming scanner setup', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const { envAdaptStatus, savePlatformConfig } = await import(
    pathToFileURL(resolve(prefix, 'node_modules/dsh-purge-community/lib/redteam/platform-config.js'))
  );
  const runtime = mkdtempSync(join(tmpdir(), 'dsh-go-redteam-test-'));
  const root = join(runtime, 'redteam');
  const previous = process.env.DSH_GO_RUNTIME_ROOT;
  try {
    process.env.DSH_GO_RUNTIME_ROOT = runtime;
    const markerDir = join(runtime, 'etc', 'dsh-app');
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(join(markerDir, 'runtime.json'), '{}');
    const bundled = envAdaptStatus(root);
    assert.equal(bundled.ready, true);
    assert.equal(bundled.reason, 'bundled-runtime');
    assert.equal(bundled.configured, false);
    assert.equal(bundled.skipped, false);
    savePlatformConfig({ envAdaptSkip: true }, root);
    assert.equal(envAdaptStatus(root).reason, 'skipped');
  } finally {
    if (previous === undefined) delete process.env.DSH_GO_RUNTIME_ROOT;
    else process.env.DSH_GO_RUNTIME_ROOT = previous;
    rmSync(runtime, { recursive: true, force: true });
  }
});

test('CodeBuddy hands CLI compaction back to DSH while preserving user cancellation', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const cli = require(resolve(prefix, 'dsh-go-integrations/codebuddy.cjs'));
  const sdk = await cli.prepare(prefix), original = sdk.query;
  const home = mkdtempSync(join(tmpdir(), 'dsh-go-precompact-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    for (const cancel of [false, true]) {
      const user = new AbortController();
      sdk.query = (args) => (async function* () {
        await args.options.hooks.PreCompact[0].hooks[0]({}, undefined, {
          signal: args.options.abortController.signal
        });
        assert.equal(args.options.abortController.signal.aborted, true);
        if (cancel) user.abort();
        throw new Error('CLI session closed');
      })();
      const out = await Array.fromAsync(cli.stream(
        { model: 'hy4std', sessionId: 'precompact-probe', signal: user.signal },
        { messages: [{ role: 'user', content: 'Synthetic' }], tools: [] },
        { root: prefix, apiKey: 'synthetic-key' }
      ));
      assert.equal(out.at(-1).reason.failure.code, cancel ? 'ABORTED' : 'CONTEXT_WINDOW_EXCEEDED');
    }
  } finally {
    sdk.query = original;
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('CodeBuddy compaction uses measured input when omitted reasoning makes history estimates larger', {
  skip: !prefix && 'prepared runtime required'
}, async () => {
  const load = (name) => import(pathToFileURL(resolve(prefix, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
  const [{ Context }, { SessionStore }, { SessionProjectionRegistry }, { TokenMeter }, llm, piai,
    { BasicCompactionEngine }] = await Promise.all([
    'cordis', 'dsh-session', 'dsh-session-projection', 'dsh-token-meter', 'dsh-llm',
    'dsh-llm-pi-ai', 'dsh-compaction-basic'
  ].map(load));
  const ctx = new Context();
  try {
    for (const plugin of [SessionStore, SessionProjectionRegistry, TokenMeter, llm.LlmRuntime, BasicCompactionEngine])
      await ctx.plugin(plugin);
    const model = { id: 'hy4std', contextWindow: 960000, maxTokens: 64000, input: ['text'] };
    await ctx.plugin(piai, { providers: {
      'custom-codebuddy': { api: 'openai-completions', baseURL: 'https://www.codebuddy.cn/v2', models: [model] },
      'custom-other': { api: 'openai-completions', baseURL: 'https://other.example.test/v1', models: [model] }
    } });
    for (const provider of ['custom-codebuddy', 'custom-other']) {
      const session = ctx.sessions.create(provider, { meta: { cwd: '/tmp' } });
      session.append('request/header', { header: { config: { provider, model: model.id } } });
      session.append('request/context', { contextWindow: model.contextWindow });
      for (let step = 0; step < 16; step++) {
        session.append('user/message', llm.createUserMessage({
          content: [{ type: 'text', text: 'A harmless short user request.' }]
        }), { surfaceOp: 'append' });
        session.append('step/start', { turn: 0, step });
        const content = [{ type: 'reasoning', text: 'x'.repeat(240000) }, { type: 'text', text: 'OK' }];
        const stream = new llm.AssistantStreamAccumulator();
        for (const [index, block] of content.entries()) {
          stream.push({ time: step, chunk: { type: 'block-start', index, blockType: block.type } });
          stream.push({ time: step, chunk: { type: block.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text: block.text } });
          stream.push({ time: step, chunk: { type: 'block-end', index, block } });
        }
        session.append('assistant/message', {
          turn: 0, step, message: llm.createAssistantMessage({ source: { provider, model: model.id }, content }),
          usage: { inputTokens: 192000, outputTokens: 60000, totalTokens: 252000 }, stream: stream.snapshot()
        }, { surfaceOp: 'append' });
        session.append('step/end', { turn: 0, step });
      }
      const measured = ctx.tokenMeter.measure(session);
      if (provider === 'custom-codebuddy') {
        assert.equal(measured.baseline.kind, 'usage');
        assert.equal(measured.totalTokens, 252000);
        assert.equal(await ctx.compaction.compactPressure({ session }, session.requestHeader(),
          new AbortController().signal, false), null);
        assert.equal(session.snapshotEvents().some((event) => event.type === 'compaction/start'), false);
        session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'y'.repeat(4000) }] }),
          { surfaceOp: 'append' });
        assert(ctx.tokenMeter.measure(session).totalTokens > measured.totalTokens, 'new user input still increases pressure');
      } else {
        assert.equal(measured.baseline.kind, 'estimated');
        assert(measured.totalTokens > 768000, 'other provider keeps the original conservative policy');
      }
    }
  } finally {
    await ctx.fiber.dispose();
  }
});
