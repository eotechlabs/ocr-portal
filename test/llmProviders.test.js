'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { llmProviders } = require('../src/services/llmProviders');

const anthropic = { id: 'anthropic', name: 'Anthropic', model: 'claude-opus-4-6' };
const openai = { id: 'openai', name: 'OpenAI', model: 'gpt-5.4' };
const both = {
  LLM_ANTHROPIC_API_KEY: 'secret-a', LLM_ANTHROPIC_MODEL: anthropic.model,
  LLM_OPENAI_API_KEY: 'secret-b', LLM_OPENAI_MODEL: openai.model
};

test('only public metadata leaves the provider catalog, including admin settings', () => {
  const service = llmProviders({
    ...both, LLM_OPENAI_URL: 'https://proxy.invalid/api?token=hidden', LLM_DEFAULT_PROVIDER: 'openai'
  });
  assert.deepEqual(service.catalog('anthropic'), {
    providers: [anthropic, openai], defaultProvider: 'openai', selectedProvider: 'anthropic'
  });
  assert.equal(service.catalog('obsolete').selectedProvider, 'openai');
  assert.deepEqual(service.adminSettings(), {
    defaultLlmProvider: 'openai',
    llmProviders: [anthropic, openai].map(p => ({ ...p, configured: true, keyConfigured: true }))
  });
});

test('selection skips providers without a key, a single model or a valid URL', () => {
  for (const patch of [
    { LLM_ANTHROPIC_API_KEY: '  ' }, { LLM_ANTHROPIC_MODEL: '' },
    { LLM_ANTHROPIC_MODEL: 'one,two' }, { LLM_ANTHROPIC_URL: 'file:///tmp/llm' }
  ]) {
    assert.deepEqual(llmProviders({ ...both, ...patch, LLM_DEFAULT_PROVIDER: 'anthropic' }).catalog('anthropic'),
      { providers: [openai], selectedProvider: 'openai', defaultProvider: 'openai' });
  }
  assert.equal(llmProviders({ ...both, LLM_DEFAULT_PROVIDER: 'other' }).catalog().selectedProvider, 'anthropic');
  assert.deepEqual(llmProviders({}).catalog(), { providers: [], selectedProvider: null, defaultProvider: null });
  assert.throws(() => llmProviders({}).forJob({}), /No LLM provider/);
});

test('legacy OCR settings can coexist with a second provider without mixing credentials', () => {
  const legacy = {
    OCR_LLM_TOKEN: 'old-key', OCR_LLM_URL: 'https://old.invalid/messages',
    OCR_LLM_MODEL: 'old-model', OCR_USE_ANTHROPIC: 'true', OCR_LLM_AUTH_HEADER: 'x-api-key'
  };
  const mixed = llmProviders({ ...legacy, LLM_OPENAI_API_KEY: 'new-key', LLM_OPENAI_MODEL: openai.model });
  assert.deepEqual(mixed.catalog().providers, [{ ...anthropic, model: 'old-model' }, openai]);
  const original = mixed.forJob({});
  assert.equal(original.apiKey, 'old-key');
  assert.equal(original.url, legacy.OCR_LLM_URL);
  assert.equal(original.authHeader, 'x-api-key');
  const gpt = mixed.forJob({ llm_provider: 'openai', llm_model: openai.model });
  assert.equal(gpt.apiKey, 'new-key');
  assert.equal(gpt.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(llmProviders({ ...legacy, OCR_USE_ANTHROPIC: 'false' }).forJob({}).id, 'openai');
  assert.equal(llmProviders({ ...legacy, OCR_LLM_AUTH_HEADER: '' }).forJob({}).authHeader, 'authorization');
  assert.deepEqual(llmProviders({ ...legacy, LLM_ANTHROPIC_URL: 'https://new.invalid' }).catalog().providers, []);
  const updated = llmProviders({ ...legacy, ...both }).forJob({});
  assert.equal(updated.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(updated.apiKey, both.LLM_ANTHROPIC_API_KEY);
  assert.equal(updated.authHeader, 'x-api-key');
});

test('queued jobs use the pinned model and rotated key or fail if the provider is disabled', () => {
  const job = { llm_provider: 'openai', llm_model: 'earlier-model' };
  const current = llmProviders({ ...both, LLM_OPENAI_API_KEY: 'rotated' });
  assert.equal(current.forJob(job).model, job.llm_model);
  assert.equal(current.forJob(job).apiKey, 'rotated');
  assert.equal(current.catalog('openai').providers[1].model, openai.model);
  const disabled = llmProviders({ ...both, LLM_OPENAI_API_KEY: '' });
  assert.throws(() => disabled.forJob(job), /no longer configured/);
  assert.throws(() => current.forJob({ llm_provider: 'openai' }));
});
