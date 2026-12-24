import { instantiateProvider, type ProviderRow } from '../../instantiate';
import {
  type ModelAdapters,
  type ModelProviderDescriptor,
  modelDescriptor,
  modelInstantiation,
} from '../model/model-descriptor';
import { AnthropicLlmProvider } from './anthropic';
import { GeminiLlmProvider } from './gemini';
import type { LlmProvider } from './llm-provider';
import { OpenAiCompatibleLlmProvider } from './openai-compatible';

const ADAPTERS: ModelAdapters<LlmProvider> = {
  'openai-compatible': OpenAiCompatibleLlmProvider,
  anthropic: AnthropicLlmProvider,
  gemini: GeminiLlmProvider,
};

export const LLM_PROVIDERS = {
  'openai-compatible': modelDescriptor('ai.llm', ADAPTERS, {
    label: 'OpenAI-compatible',
    vendor: 'OpenAI-compatible',
    description: 'OpenAI or any OpenAI-compatible API',
    transport: 'openai-compatible',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'optional',
  }),
  anthropic: modelDescriptor('ai.llm', ADAPTERS, {
    label: 'Anthropic (Claude)',
    vendor: 'Anthropic',
    description: 'Claude models from Anthropic',
    transport: 'anthropic',
    model: 'claude-opus-5-5',
    apiKey: true,
  }),
  gemini: modelDescriptor('ai.llm', ADAPTERS, {
    label: 'Google Gemini',
    vendor: 'Gemini',
    description: 'Gemini models from Google',
    transport: 'gemini',
    model: 'gemini-1.5-flash',
    apiKey: true,
  }),
  ollama: modelDescriptor('ai.llm', ADAPTERS, {
    label: 'Ollama (self-hosted)',
    vendor: 'Ollama',
    description: 'A model you run yourself with Ollama',
    transport: 'openai-compatible',
    model: 'llama3.1',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: false,
  }),
  'lm-studio': modelDescriptor('ai.llm', ADAPTERS, {
    label: 'LM Studio (self-hosted)',
    vendor: 'LM Studio',
    description: 'A model you run yourself with LM Studio',
    transport: 'openai-compatible',
    model: 'qwen2.5-7b-instruct',
    baseUrl: 'http://localhost:1234/v1',
    apiKey: 'optional',
  }),
  vllm: modelDescriptor('ai.llm', ADAPTERS, {
    label: 'vLLM (self-hosted)',
    vendor: 'vLLM',
    description: 'A model you serve yourself with vLLM',
    transport: 'openai-compatible',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    baseUrl: 'http://localhost:8000/v1',
    apiKey: 'optional',
  }),
  openrouter: modelDescriptor('ai.llm', ADAPTERS, {
    label: 'OpenRouter',
    vendor: 'OpenRouter',
    description: 'Models from many vendors through OpenRouter',
    transport: 'openai-compatible',
    model: 'openai/gpt-4o-mini',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: true,
  }),
} satisfies Record<string, ModelProviderDescriptor<'ai.llm', LlmProvider>>;

export const LLM_INSTANTIATION = modelInstantiation<'ai.llm', LlmProvider>('ai.llm', LLM_PROVIDERS);

export async function getLlmProvider(row: ProviderRow): Promise<LlmProvider> {
  return (await instantiateProvider(LLM_INSTANTIATION, row)).instance;
}
