'use strict';

const PROVIDERS = [
  { id: 'anthropic', name: 'Anthropic', url: 'https://api.anthropic.com/v1/messages' },
  { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1/chat/completions' }
];

function providerName(id) {
  return PROVIDERS.find(p => p.id === id)?.name;
}

function validEndpoint(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

// Read a provider as a whole. Never send a legacy token to a newly configured URL.
function readProvider({ id, name, url: defaultUrl }, env) {
  const prefix = 'LLM_' + id.toUpperCase();
  let apiKey = env[prefix + '_API_KEY']?.trim();
  let model = env[prefix + '_MODEL']?.trim();
  let url = env[prefix + '_URL']?.trim();
  let authHeader = id === 'anthropic' ? 'x-api-key' : 'authorization';

  const legacyAnthropic = /^(true|yes|1)$/i.test(env.OCR_USE_ANTHROPIC?.trim() || 'true');
  if (!apiKey && !model && !url && id === (legacyAnthropic ? 'anthropic' : 'openai')) {
    apiKey = env.OCR_LLM_TOKEN?.trim();
    model = env.OCR_LLM_MODEL?.trim();
    url = env.OCR_LLM_URL?.trim();
    authHeader = env.OCR_LLM_AUTH_HEADER?.trim() || 'authorization';
  }
  url ||= defaultUrl;
  const configured = Boolean(apiKey && model && !/[,\s]/.test(model) && validEndpoint(url));
  return { id, name, model: model || null, configured, apiKey, url, authHeader };
}

function llmProviders(env = process.env) {
  const all = PROVIDERS.map(p => readProvider(p, env));
  const available = all.filter(p => p.configured);
  const preferred = env.LLM_DEFAULT_PROVIDER?.trim().toLowerCase();
  const fallback = available.find(p => p.id === preferred) || available[0];
  const defaultProvider = fallback?.id ?? null;

  return {
    catalog(userPreference) {
      return {
        defaultProvider,
        selectedProvider: available.find(p => p.id === userPreference)?.id ?? defaultProvider,
        providers: available.map(({ id, name, model }) => ({ id, name, model }))
      };
    },
    adminSettings() {
      return {
        defaultLlmProvider: defaultProvider,
        llmProviders: all.map(({ id, name, model, configured, apiKey }) =>
          ({ id, name, model, configured, keyConfigured: Boolean(apiKey) }))
      };
    },
    // Only the worker gets credentials. Old unassigned jobs use the system
    // default once. A queued job keeps its model even after a config change.
    forJob({ llm_provider: id, llm_model: model }) {
      if (id == null && model == null) {
        if (!fallback) throw new Error('No LLM provider is configured.');
        return fallback;
      }
      const provider = available.find(p => p.id === id);
      if (!provider || !model) throw new Error('The selected LLM provider is no longer configured.');
      return { ...provider, model };
    }
  };
}

module.exports = { llmProviders, providerName };
