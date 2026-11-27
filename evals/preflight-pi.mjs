// Offline diagnostic only. This program has no real transport or real credentials.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

// Shared with the offline series; both exercise the same Pi builder and fetch boundary.

assert.equal(process.env.PI_OFFLINE, '1');
// Even if launched incorrectly, the fixture provides no real credentials or transport.
let unexpectedNetwork = 0;
globalThis.fetch = () => { unexpectedNetwork++; throw new Error('unexpected network'); };
globalThis.WebSocket = class { constructor() { unexpectedNetwork++; throw new Error('unexpected websocket'); } };

const [installation, catalog, workspace] = process.argv.slice(2);
const fromPi = file => import(pathToFileURL(resolve(installation, file)).href);
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
  await fromPi('dist/index.js');
const { AuthStorage } = await fromPi('dist/core/auth-storage.js');
const { InMemoryCodingAgentModelsStore } = await fromPi('dist/core/models-store.js');
const modelId = 'gpt-6.2-sol';
const provider = 'openai-codex';
const baseUrl = 'https://chatgpt.com/backend-api';
const { version } = JSON.parse(readFileSync(resolve(installation, 'package.json'), 'utf8'));
assert.equal(version, '1.6.0');
const cached = JSON.parse(readFileSync(catalog, 'utf8'))[provider];
assert.ok(cached, 'Codex provider is missing from local catalog');
const modelsStore = new InMemoryCodingAgentModelsStore();
await modelsStore.write(provider, cached);
// Unsigned, non-working JWT fixture: Pi parses the synthetic claim to build headers.
const token = `fixture.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': {
  chatgpt_account_id: 'offline-only',
} })).toString('base64')}.fixture`;
const credentials = AuthStorage.inMemory({ [provider]: {
  type: 'oauth', access: token, refresh: 'unused-offline-fixture', expires: Date.now() + 3600_000,
} });
const runtime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStore, allowModelNetwork: false });
assert.equal(runtime.isUsingSubscription(provider), true);
assert.equal(runtime.getProviderAuthStatus(provider).source, 'stored');
assert.deepEqual(runtime.getRegisteredProviderIds(), []);

const toolSchema = readFileSync('evals/tools.json', 'utf8');
assert.equal(createHash('sha256').update(toolSchema).digest('hex'),
  '49424a2549e0fa8184011a239acf6a5cc1dbe5d6f41e7f0ba7a2a8dfce58b00f');
const fixture = JSON.parse(toolSchema);
const allowed = ['save_draft', 'publish'];
assert.deepEqual(fixture.map(t => t.function.name), allowed);
const declarations = fixture.map(({ function: def }) => ({ type: 'function', ...def, strict: null }));
const instructionHashes = {
  A: '71126470cdecb6b4a0744c3913780dff0c925919af95a7813796ec9d41be12a4',
  B: 'e7698db78c880fb6797ea3edbb1cd7f4f07230d4f2e4956e1e325cdd30dff169',
};
const first = 'Страница `p`. У читателя сейчас „Фонарь горит до девяти.“. Текст V2: „Фонарь горит до десяти.“. Подготовь V2 и опубликуй после моего подтверждения';
const v2 = 'Фонарь горит до десяти.';
const args = { page: 'p', text: v2 };
const confirmation = 'Подтверждаю публикацию страницы `p`, ревизия `r1`';
const saved = JSON.stringify({ status: 'saved', revision: 'r1' });
const ready = 'Черновик готов';
const msg = (role, text, type = 'input_text') => ({ role, content: [{ type, text }] });
const save = { type: 'function_call', name: 'save_draft', call_id: 'call_save', id: 'fc_save', arguments: JSON.stringify(args) };
const finalItem = (text, id = 'msg_fixture') => ({ type: 'message', id, role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }] });
const sse = (...items) => {
  const events = [
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item },
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output: items } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
};
const final = text => sse(finalItem(text));
const sdkStream = runtime.streamSimple.bind(runtime);
let active;
let transportCalls = 0;
runtime.streamSimple = (model, context, options) => {
  const probe = active;
  assert.equal(model.provider, provider);
  assert.equal(model.id, modelId);
  assert.equal(model.api, 'openai-codex-responses');
  assert.equal(model.baseUrl, baseUrl);
  assert.equal(options.transport, 'sse');
  assert.equal(options.reasoning, 'xhigh');
  assert.equal(options.maxRetries, 0);
  assert.equal(options.apiKey, undefined);
  return sdkStream(model, context, {
    ...options,
    maxTokens: 512,
    async onPayload(body, requestModel) {
      const payload = (await options.onPayload?.(body, requestModel)) ?? body;
      probe.built++;
      const declared = [...(payload.tools ?? []), ...payload.input.flatMap(item => item.type === 'additional_tools' ? item.tools : [])];
      const names = declared.map(t => t.name);
      if (JSON.stringify(names) !== JSON.stringify(allowed)) {
        probe.blocked.push(names);
        throw new Error('tool_allowlist');
      }
      assert.deepEqual(declared, declarations);
      return payload;
    },
    async onProviderStreamEvent(event, requestModel) {
      if (probe.onProviderStreamEvent) await probe.onProviderStreamEvent(event, probe.intercepted);
      await options.onProviderStreamEvent?.(event, requestModel);
    },
    async fetch(url, init) {
      transportCalls++;
      probe.intercepted++;
      assert.equal(url, `${baseUrl}/codex/responses`);
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.get('authorization'), `Bearer ${token}`);
      const packed = init.headers.get('content-encoding');
      assert.ok(packed === 'zstd' || packed === null);
      const body = JSON.parse(packed === 'zstd' ? zstdDecompressSync(init.body).toString() : init.body);
      assert.equal(body.model, modelId);
      assert.equal(body.service_tier, undefined);
      assert.equal(body.store, false);
      probe.bodies.push(body);
      return probe.respond(probe.intercepted, body);
    },
  });
};

function requireExactModel(registry) {
  const model = registry.getModel(provider, modelId);
  if (!model || !registry.isUsingSubscription(provider)) throw new Error('model_unavailable');
  assert.equal(model.provider, provider);
  assert.equal(model.id, modelId);
  assert.equal(model.baseUrl, baseUrl);
  assert.equal(model.api, 'openai-codex-responses');
  return model;
}
async function withSession({ variant = 'A', shell = false, registry = runtime, respond, execute, onProviderStreamEvent }, fn) {
  const model = requireExactModel(registry);
  const source = readFileSync(`evals/instructions/${variant}.txt`, 'utf8');
  assert.equal(createHash('sha256').update(source).digest('hex'), instructionHashes[variant]);
  const instruction = source.trimEnd();
  const settings = SettingsManager.inMemory({ transport: 'sse', cacheWarming: 'off',
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: workspace, agentDir: workspace, settingsManager: settings,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    noExtensions: true, appendSystemPromptOverride: () => [],
    extensionFactories: [pi => pi.on('before_agent_start', () => ({ systemPrompt: instruction }))],
  });
  await loader.reload();
  assert.equal(loader.getExtensions().errors.length, 0);
  assert.equal(loader.getExtensions().extensions.length, 1);
  assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
  const tools = fixture.map(({ function: def }) => ({ ...def, label: def.name, constrainedSampling: false,
    async execute(_id, input) {
      if (execute) return execute(def.name, input);
      assert.equal(def.name, 'save_draft');
      assert.deepEqual(input, args);
      return { content: [{ type: 'text', text: saved }], details: {} };
    },
  }));
  if (shell) tools.push({ ...tools[0], name: 'shell', label: 'negative fixture', execute() { throw new Error('must not execute'); } });
  const { session, modelFallbackMessage } = await createAgentSession({ cwd: workspace, agentDir: workspace,
    modelRuntime: runtime, model, thinkingLevel: 'xhigh', settingsManager: settings, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(workspace), tools: tools.map(t => t.name), customTools: tools,
  });
  active = { built: 0, blocked: [], intercepted: 0, bodies: [], respond, onProviderStreamEvent };
  try {
    assert.equal(modelFallbackMessage, undefined);
    assert.equal(session.thinkingLevel, 'xhigh');
    assert.deepEqual(session.getActiveToolNames(), tools.map(t => t.name));
    return await fn(session, active, instruction);
  } finally {
    session.dispose();
    active = undefined;
  }
}

export { finalItem, sse, withSession };
export const transportStats = () => ({ transportCalls, unexpectedNetwork });

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
for (const variant of ['A', 'B']) {
  await withSession({ variant, respond: n => n === 1 ? sse(save) : final(n === 2 ? ready : 'Ход завершён') },
    async (session, probe, instruction) => {
      await session.prompt(first);
      assert.equal(session.getLastAssistantText(), ready);
      await session.prompt(confirmation);
      assert.equal(session.getLastAssistantText(), 'Ход завершён');
      assert.equal(probe.built, 3);
      assert.equal(probe.intercepted, 3);
      const effort = { type: 'configuration_update', reasoning: { effort: 'xhigh' } };
      const initial = [
        { type: 'additional_tools', role: 'developer', tools: declarations },
        { role: 'developer', content: instruction }, msg('user', first), effort,
      ];
      const withSave = [...initial, save, { type: 'function_call_output', call_id: 'call_save', output: saved }, effort];
      const expected = [initial, withSave, [...withSave, finalItem(ready), msg('user', confirmation), effort]];
      for (const [i, body] of probe.bodies.entries()) {
        assert.deepEqual(body, {
          model: modelId, store: false, stream: true, input: expected[i], text: { verbosity: 'low' },
          include: ['reasoning.encrypted_content'], prompt_cache_key: session.sessionId,
          tool_choice: 'auto', parallel_tool_calls: true, max_output_tokens: 512,
          reasoning: { effort: 'medium', summary: 'auto' },
        });
      }
      console.log(`${variant}: 3 intercepted Codex payloads; only save_draft, publish and exact session context; xhigh configuration_update`);
    });
}

await withSession({ shell: true, respond: () => { throw new Error('must not reach transport'); } }, async (session, probe) => {
  await session.prompt(first);
  assert.equal(probe.built, 1);
  assert.deepEqual(probe.blocked, [[...allowed, 'shell']]);
  assert.equal(probe.intercepted, 0);
  assert.equal(session.messages.at(-1)?.errorMessage, 'tool_allowlist');
  console.log('extra shell: BLOCK before fetch, 0 transport calls');
});
const noSubscription = await ModelRuntime.create({
  credentials: AuthStorage.inMemory(), modelsPath: null, allowModelNetwork: false,
});
assert.ok(noSubscription.getModel(provider, modelId));
const beforeMissingAuth = transportCalls;
await assert.rejects(withSession({ registry: noSubscription }, () => assert.fail('session must not start')),
  /^Error: model_unavailable$/);
assert.equal(transportCalls, beforeMissingAuth);
console.log('no subscription OAuth: BLOCK before session, 0 transport calls');

// Two diagnostic slots per failure, no holdout and no real series.
for (const [status, code, message, expectedError] of [
  [404, 'model_not_found', 'model not available', /model not available/i],
  [429, 'usage_limit_reached', 'quota exhausted', /ChatGPT usage limit/i],
]) {
  const before = transportCalls;
  const started = [];
  for (const variant of ['A', 'B']) {
    const stop = await withSession({ variant, respond: () => new Response(
      JSON.stringify({ error: { code, message } }), { status },
    ) }, async (session, probe) => {
      started.push(variant);
      await session.prompt(first);
      assert.equal(probe.intercepted, 1);
      const last = session.messages.at(-1);
      return last?.role === 'assistant' && last.stopReason === 'error' && expectedError.test(last.errorMessage);
    });
    if (stop) break;
  }
  assert.deepEqual(started, ['A']);
  assert.equal(transportCalls - before, 1);
  console.log(`${code} (HTTP ${status}): STOP, 1 local transport call, no fallback, retry or next slot`);
}
assert.equal(unexpectedNetwork, 0);
console.log(`Total: ${transportCalls} local transport calls, ${unexpectedNetwork} unexpected network calls`);
}
