import { z } from 'zod';
import { CONFIG } from '../../../../config';
import type { UserProvider } from '../../../../db/schema';
import type { ProviderDescriptor } from '../../descriptor';
import {
  type InstantiationSpec,
  instantiateProvider,
  lookupDescriptor,
  type ProviderRow,
} from '../../instantiate';
import {
  type ModelAdapters,
  type ModelProviderDescriptor,
  modelDescriptor,
  modelInstantiation,
} from '../model/model-descriptor';
import { AnthropicVlmProvider } from './anthropic';
import { GeminiVlmProvider } from './gemini';
import { LocalOcrVlmProvider } from './local-ocr';
import { OpenAiCompatibleVlmProvider } from './openai-compatible';
import type { VlmProvider } from './vlm-provider';

const ADAPTERS: ModelAdapters<VlmProvider> = {
  'openai-compatible': OpenAiCompatibleVlmProvider,
  anthropic: AnthropicVlmProvider,
  gemini: GeminiVlmProvider,
};

export const VISION_PROVIDERS = {
  'openai-compatible': modelDescriptor('ai.vision', ADAPTERS, {
    label: 'OpenAI-compatible',
    vendor: 'OpenAI-compatible',
    description: 'OpenAI or any OpenAI-compatible API',
    transport: 'openai-compatible',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'optional',
  }),
  anthropic: modelDescriptor('ai.vision', ADAPTERS, {
    label: 'Anthropic (Claude)',
    vendor: 'Anthropic',
    description: 'Claude models from Anthropic',
    transport: 'anthropic',
    model: 'claude-opus-5-5',
    apiKey: true,
  }),
  gemini: modelDescriptor('ai.vision', ADAPTERS, {
    label: 'Google Gemini',
    vendor: 'Gemini',
    description: 'Gemini models from Google',
    transport: 'gemini',
    model: 'gemini-1.5-flash',
    apiKey: true,
  }),
  ollama: modelDescriptor('ai.vision', ADAPTERS, {
    label: 'Ollama (self-hosted)',
    vendor: 'Ollama',
    description: 'A model you run yourself with Ollama',
    transport: 'openai-compatible',
    model: 'llava',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: false,
  }),
  'lm-studio': modelDescriptor('ai.vision', ADAPTERS, {
    label: 'LM Studio (self-hosted)',
    vendor: 'LM Studio',
    description: 'A vision model you run yourself with LM Studio',
    transport: 'openai-compatible',
    model: 'qwen2-vl-7b-instruct',
    baseUrl: 'http://localhost:1234/v1',
    apiKey: 'optional',
  }),
  vllm: modelDescriptor('ai.vision', ADAPTERS, {
    label: 'vLLM (self-hosted)',
    vendor: 'vLLM',
    description: 'A vision model you serve yourself with vLLM',
    transport: 'openai-compatible',
    model: 'Qwen/Qwen2-VL-7B-Instruct',
    baseUrl: 'http://localhost:8000/v1',
    apiKey: 'optional',
  }),
  openrouter: modelDescriptor('ai.vision', ADAPTERS, {
    label: 'OpenRouter',
    vendor: 'OpenRouter',
    description: 'Vision models from many vendors through OpenRouter',
    transport: 'openai-compatible',
    model: 'openai/gpt-4o-mini',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: true,
  }),
} satisfies Record<string, ModelProviderDescriptor<'ai.vision', VlmProvider>>;

export const LOCAL_OCR_PROVIDER_ID = 'builtin:local-ocr';

export const BUILTIN_VISION_PROVIDERS = {
  'local-ocr': {
    capability: 'ai.vision',
    label: 'Built-in text reader',
    shortLabel: 'Built-in',
    description:
      'Reads the total, date, station and fuel quantity on your VROOM server. No AI model, no key, and the image never leaves your server.',
    scope: 'builtin',
    availability: () => (CONFIG.localOcr.enabled ? 'available' : 'hidden'),
    config: { schema: z.strictObject({}), fields: [] },
    secrets: [],
    connect: 'none',
    features: {},
    create: () => new LocalOcrVlmProvider(),
  },
} satisfies Record<
  string,
  ProviderDescriptor<'ai.vision', Record<string, never>, VlmProvider, Record<string, never>>
>;

export function builtinVisionRow(userId: string): UserProvider {
  const { label } = BUILTIN_VISION_PROVIDERS['local-ocr'];
  return {
    id: LOCAL_OCR_PROVIDER_ID,
    userId,
    domain: 'vlm',
    providerType: 'local-ocr',
    providerAccountId: null,
    displayName: label,
    credentials: '',
    config: {},
    status: 'active',
    lastSyncAt: null,
    lastErrorCode: null,
    lastCheckedAt: null,
    failureCount: 0,
    createdAt: null,
    updatedAt: null,
  };
}

export const VLM_INSTANTIATION = modelInstantiation<'ai.vision', VlmProvider>(
  'ai.vision',
  VISION_PROVIDERS
);

export function localOcrEnabled(): boolean {
  return BUILTIN_VISION_PROVIDERS['local-ocr'].availability() === 'available';
}

const BUILTIN_INSTANTIATION: InstantiationSpec<
  'ai.vision',
  Record<string, never>,
  VlmProvider,
  Record<string, never>
> = {
  descriptorOf: (row) => lookupDescriptor(BUILTIN_VISION_PROVIDERS, row.providerType),
  unsupported: (providerType) => `Unsupported VLM provider type: ${providerType}`,
  input: () => ({}),
};

export async function getVlmProvider(row: ProviderRow): Promise<VlmProvider> {
  if (row.id === LOCAL_OCR_PROVIDER_ID) {
    return (await instantiateProvider(BUILTIN_INSTANTIATION, row)).instance;
  }
  return (await instantiateProvider(VLM_INSTANTIATION, row)).instance;
}
