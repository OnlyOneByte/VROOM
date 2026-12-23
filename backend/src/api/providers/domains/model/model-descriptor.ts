import { z } from 'zod';
import { ValidationError } from '../../../../errors';
import {
  ALLOW_PRIVATE,
  assertSafeOutboundUrl,
  type PrivateEndpointPolicy,
} from '../../../../utils/outbound-url';
import { alwaysAvailable, type FieldSpec, type ProviderDescriptor } from '../../descriptor';
import { type InstantiationSpec, lookupDescriptor } from '../../instantiate';
import type { ModelDomainLabel } from './model-transport';

export interface ModelProviderSettings {
  apiKey?: string;
  model: string;
  baseUrl?: string;
  outbound: PrivateEndpointPolicy;
}

export type ModelCapability = 'ai.llm' | 'ai.vision';
export type ModelTransport = 'openai-compatible' | 'anthropic' | 'gemini';

type AdapterCtor<P> = new (settings: ModelProviderSettings) => P;
export type ModelAdapters<P> = Record<ModelTransport, AdapterCtor<P>>;

export type ModelProviderDescriptor<Cap extends ModelCapability, P> = ProviderDescriptor<
  Cap,
  ModelProviderSettings,
  P,
  Record<string, never>
>;

export const MODEL_DOMAIN_LABEL: Record<ModelCapability, ModelDomainLabel> = {
  'ai.llm': 'LLM',
  'ai.vision': 'VLM',
};

export interface ModelVendorSpec {
  label: string;
  vendor: string;
  description: string;
  transport: ModelTransport;
  model: string;
  baseUrl?: string;
  apiKey: boolean | 'optional';
}

function modelConfigSchema(domain: ModelDomainLabel, needsBaseUrl: boolean) {
  const modelMessage = `${domain} config must include a model name`;
  const baseUrlMessage = `Self-hosted or OpenAI-compatible ${domain} requires a base URL`;
  return z
    .strictObject({
      model: z.string({ message: modelMessage }).min(1, modelMessage),
      baseUrl: needsBaseUrl
        ? z.string({ message: baseUrlMessage }).min(1, baseUrlMessage)
        : z.string().optional(),
    })
    .superRefine((config, ctx) => {
      if (typeof config.baseUrl !== 'string') return;
      try {
        assertSafeOutboundUrl(config.baseUrl, `${domain} base URL`, ALLOW_PRIVATE);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message, path: ['baseUrl'] });
      }
    });
}

export function modelDescriptor<Cap extends ModelCapability, P>(
  capability: Cap,
  adapters: ModelAdapters<P>,
  spec: ModelVendorSpec
): ModelProviderDescriptor<Cap, P> {
  const domain = MODEL_DOMAIN_LABEL[capability];
  const fields: FieldSpec[] = [
    { key: 'model', label: 'Model', kind: 'text', required: true, default: spec.model },
  ];
  if (spec.baseUrl) {
    fields.push({
      key: 'baseUrl',
      label: 'Base URL',
      kind: 'url',
      required: true,
      default: spec.baseUrl,
    });
  }
  return {
    capability,
    label: spec.label,
    shortLabel: spec.vendor,
    description: spec.description,
    scope: 'user',
    availability: alwaysAvailable,
    config: { schema: modelConfigSchema(domain, !!spec.baseUrl), fields },
    secrets: spec.apiKey
      ? [
          {
            key: 'apiKey',
            label: 'API key',
            required: spec.apiKey === true,
            reenterWhenChanged: ['baseUrl'],
          },
        ]
      : [],
    connect: 'form',
    features: {},
    create: (settings) => {
      if (spec.baseUrl && !settings.baseUrl) {
        throw new ValidationError(`${spec.vendor} ${domain} requires a base URL`);
      }
      if (spec.apiKey === true && !settings.apiKey) {
        throw new ValidationError(`${spec.vendor} ${domain} requires an API key`);
      }
      return new adapters[spec.transport](settings);
    },
  };
}

export function modelInstantiation<Cap extends ModelCapability, P>(
  capability: Cap,
  descriptors: Record<string, ModelProviderDescriptor<Cap, P>>
): InstantiationSpec<Cap, ModelProviderSettings, P, Record<string, never>> {
  const domain = MODEL_DOMAIN_LABEL[capability];
  return {
    descriptorOf: (row) => lookupDescriptor(descriptors, row.providerType),
    unsupported: (providerType) => `Unsupported ${domain} provider type: ${providerType}`,
    credentials: 'always',
    outboundTargets: ({ config }) => [{ url: config.baseUrl, label: `${domain} base URL` }],
    input: ({ config, credentials, outbound }) => ({
      apiKey: typeof credentials.apiKey === 'string' ? credentials.apiKey : undefined,
      model: config.model as string,
      baseUrl: typeof config.baseUrl === 'string' ? config.baseUrl : undefined,
      outbound,
    }),
  };
}
