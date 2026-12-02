// The official configuration contains the complete catalog. The SDK's
// get_available_models control request only lists the default CLI agent's subset.
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const efforts = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const mediaTags = new Set(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video']);
const positive = (value) => Number.isSafeInteger(value) && value > 0;

function normalize(models) {
  if (!Array.isArray(models) || !models.length || models.length > 1000)
    throw Error('CODEBUDDY_CATALOG_EMPTY');
  const ids = new Set();
  const result = [];
  for (const raw of models) {
    if (!raw || typeof raw !== 'object') throw Error('CODEBUDDY_CATALOG_INVALID');
    if (raw.disabled === true) continue;
    if (Array.isArray(raw.tags) && raw.tags.some((tag) => mediaTags.has(tag))) continue;
    if (typeof raw.id !== 'string' || !raw.id || ids.has(raw.id)) throw Error('CODEBUDDY_CATALOG_INVALID');
    ids.add(raw.id);
    const contextWindow = positive(raw.maxInputTokens)
      ? raw.maxInputTokens
      : raw.contextWindow?.defaultLength;
    if (!positive(contextWindow) || !positive(raw.maxOutputTokens))
      throw Error('CODEBUDDY_CATALOG_LIMITS_UNKNOWN');
    const declared = raw.reasoning?.supportedEfforts;
    const levels = Array.isArray(declared)
      ? declared.filter((level) => efforts.has(level))
      : [raw.reasoning?.defaultEffort || raw.reasoning?.effort].filter((level) => efforts.has(level));
    const reasoningEfforts =
      raw.supportsReasoning === false
        ? false
        : levels.length
          ? {
              ...(raw.reasoning?.canDisableThinking === true ? { off: null } : {}),
              ...Object.fromEntries(levels.map((level) => [level, level]))
            }
          : undefined;
    const credits = typeof raw.credits === 'string' && /^x(\d+(?:\.\d+)?)\s*(?:credits)?$/i.exec(raw.credits.trim());
    const creditMultiplier = credits ? Number(credits[1]) : undefined;
    result.push({
      id: raw.id,
      name: typeof raw.name === 'string' ? raw.name : raw.id,
      contextWindow,
      maxTokens: raw.maxOutputTokens,
      ...(Number.isFinite(creditMultiplier) ? { creditMultiplier } : {}),
      inputModalities:
        raw.supportsImages === true && raw.disabledMultimodal !== true ? ['text', 'image'] : ['text'],
      ...(reasoningEfforts === undefined ? {} : { reasoningEfforts })
    });
  }
  if (!result.length) throw Error('CODEBUDDY_CATALOG_EMPTY');
  return result;
}

async function discover({ apiKey, root = path.resolve(__dirname, '..'), signal, timeoutMs = 30000 }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw Error('INVALID_CREDENTIAL');
  if (signal?.aborted) throw Error('ABORTED');
  const { version } = JSON.parse(await readFile(path.join(root, 'node_modules/@tencent-ai/agent-sdk/cli/package.json'), 'utf8'));
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    if (signal?.aborted) abort();
    // Match the official CLI's configuration request headers. Without its CLI
    // user agent this endpoint answers a different, legacy configuration shape.
    const response = await fetch('https://copilot.tencent.com/v3/config', {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'X-API-Key': apiKey,
        'X-Product': 'SaaS',
        'User-Agent': `CLI/${version} CodeBuddy/${version}`,
        'Cache-Control': 'no-cache'
      },
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal
    });
    if (response.status === 401 || response.status === 403) throw Error('INVALID_CREDENTIAL');
    if (!response.ok) throw Error('CODEBUDDY_CATALOG_HTTP_ERROR');
    const body = await response.json();
    if (body.code !== 0 || !Array.isArray(body.data?.models)) throw Error('CODEBUDDY_CATALOG_INVALID');
    return normalize(body.data.models);
  } catch (error) {
    if (controller.signal.aborted) throw Error(signal?.aborted ? 'ABORTED' : 'CODEBUDDY_CATALOG_TIMEOUT');
    // Never include upstream bodies/headers or fetch errors containing credentials.
    if (/^(?:INVALID_CREDENTIAL|CODEBUDDY_CATALOG_[A-Z_]+)$/.test(error?.message)) throw error;
    throw Error('CODEBUDDY_CATALOG_FAILED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
module.exports = { discover, normalize };
