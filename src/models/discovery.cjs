'use strict';
const { directFetch } = require('../network/direct-fetch.cjs');
const { ModelDiscoveryError, discoveryFailure } = require('./discovery-error.cjs');

const MAX_PAGE_BYTES = 4 * 1024 * 1024, MAX_LIST_BYTES = 16 * 1024 * 1024, MAX_MODELS = 20000, MAX_PAGES = 20;

// Model lists arrive in one of two shapes: the OpenAI body itself, or that body
// wrapped in the gateway's own envelope ({code, message, data: {object, data}}).
// Only the bare shape was accepted, so an envelope was reported as "no model
// list" — a message users read as "this provider has no /models endpoint",
// hiding the real cause behind a wrong conclusion.
function modelList(json) {
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json?.data?.data)) return json.data.data;
  return null;
}
// /models entries sometimes describe reasoning support explicitly. The
// tri-state result (true/false/null) feeds `reasoningEffort` on freshly
// imported models: null means "no evidence" and leaves the id heuristic in
// charge, while false actively suppresses it.
function reasoningSupport(info) {
  if (!info || typeof info !== 'object') return null;
  if (info.capabilities && typeof info.capabilities === 'object' && !Array.isArray(info.capabilities)) {
    for (const key of ['reasoning', 'reasoning_effort', 'thinking', 'effort']) {
      if (typeof info.capabilities[key] === 'boolean') return info.capabilities[key];
    }
  }
  if (typeof info.reasoning === 'boolean') return info.reasoning;
  if (typeof info.supports_reasoning === 'boolean') return info.supports_reasoning;
  const params = Array.isArray(info.supported_parameters) ? info.supported_parameters
    : (Array.isArray(info.supported_params) ? info.supported_params : null);
  if (params) {
    if (!params.length) return null;
    const lowered = params.filter(value => typeof value === 'string').map(value => value.toLowerCase());
    if (lowered.some(value => value === 'reasoning' || value === 'reasoning_effort' || value.startsWith('reasoning.'))) return true;
    return false;
  }
  return null;
}
async function readBody(body, maxBytes, signal) {
  if (!body) throw new SyntaxError('Missing model list body');
  const reader = body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw discoveryFailure('model_discovery_limit');
      chunks.push(Buffer.from(value));
    }
    return { json: JSON.parse(Buffer.concat(chunks, size).toString('utf8')), size };
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
async function discover(provider, { request = directFetch, signal: callerSignal, timeoutMs = 45000 } = {}) {
  const anthropic = provider.apiFormat === 'anthropic';
  const base = anthropic ? { 'anthropic-version': '2023-06-01', 'x-api-key': provider.apiKey } : { Authorization: 'Bearer ' + provider.apiKey };
  // The override decouples the discovery endpoint from the chat endpoint
  // (e.g. a gateway whose anthropic-style baseUrl serves no /models there).
  // The same vendor still owns both, so one extra credential header costs
  // nothing: gateways that only accept one style simply ignore the other.
  // Legacy configs predate modelsMode: a stored modelsUrl reads as 'url'.
  const mode = provider.modelsMode || (provider.modelsUrl ? 'url' : 'auto');
  const override = mode === 'url' && typeof provider.modelsUrl === 'string' ? provider.modelsUrl.trim() : '';
  const headers = override
    ? { ...base, Authorization: 'Bearer ' + provider.apiKey, 'x-api-key': provider.apiKey }
    : base;
  const budget = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, budget]) : budget;
  const listed = [];
  const seenCursors = new Set();
  let after = null, remainingBytes = MAX_LIST_BYTES, pageSignalAborted = false;
  try {
    // Anthropic's /models is paginated; OpenAI-compatible providers return a single page.
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(override || provider.baseUrl.replace(/\/$/, '') + '/models');
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API 地址必须以 http:// 或 https:// 开头'); // i18n-data: matched by activation/errors.cjs safeError
      // A derived endpoint takes the anthropic page size. An explicit override is
      // requested verbatim on its first page, so the address the user typed is what
      // goes on the wire; after_id is only added once the response itself declares
      // a further page, which is exactly when the parameter is meaningful.
      if (anthropic) {
        if (!override) url.searchParams.set('limit', '1000');
        if (after) url.searchParams.set('after_id', after);
      }
      const pageSignal = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
      let response, body;
      try {
        response = await request(url, { headers, redirect: 'error', signal: pageSignal });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new ModelDiscoveryError(response.status);
        }
        body = await readBody(response.body, Math.min(MAX_PAGE_BYTES, remainingBytes), pageSignal);
      } catch (error) {
        if (pageSignal.aborted && (error?.name === 'TimeoutError' || error?.name === 'AbortError')) pageSignalAborted = true;
        throw error;
      }
      remainingBytes -= body.size;
      const json = body.json;
      const list = modelList(json);
      if (!list) throw new Error('API 未返回模型列表'); // i18n-data: matched by activation/errors.cjs safeError
      if (list.length > MAX_MODELS - listed.length) throw discoveryFailure('model_discovery_limit');
      for (const entry of list) listed.push(entry);
      const meta = Array.isArray(json?.data) ? json : json.data;
      if (!anthropic || !meta?.has_more) break;
      const cursor = typeof meta.last_id === 'string' ? meta.last_id : '';
      if (!cursor || seenCursors.has(cursor) || page + 1 >= MAX_PAGES) throw discoveryFailure('model_discovery_incomplete');
      seenCursors.add(cursor);
      after = cursor;
    }
  } catch (error) {
    if (!callerSignal?.aborted && (budget.aborted || pageSignalAborted))
      throw discoveryFailure('model_discovery_timeout');
    throw error;
  }
  const old = new Map(provider.models.map(m => [m.id, m]));
  const limits = new Map(listed.filter(m => m && typeof m.id === 'string').map(m => [m.id, m]));
  const positive = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  provider.models = [...new Set(listed.map(m => m?.id).filter(id => typeof id === 'string' && id.length <= 256))].map(id => {
    if (old.has(id)) return old.get(id);
    const info = limits.get(id);
    const support = reasoningSupport(info);
    const contextWindow = positive(info.max_input_tokens) ?? positive(info.context_length)
      ?? positive(info.max_context_length) ?? positive(info.max_model_len) ?? 272000;
    const maxOutputTokens = Math.min(positive(info.max_tokens) ?? positive(info.max_output_tokens)
      ?? positive(info.max_completion_tokens) ?? 131072, contextWindow);
    return { id, label: provider.name + ' · ' + id, efforts: [], contextWindow, maxOutputTokens,
      ...(support === null ? {} : { reasoningEffort: support }) };
  });
  return provider.models.length;
}
module.exports = { discover };
