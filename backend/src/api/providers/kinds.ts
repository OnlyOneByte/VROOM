import type { Capability } from './descriptor';

export type ProviderDomain = 'storage' | 'auth' | 'llm' | 'vlm' | 'geo';

interface KindSpec {
  domain: ProviderDomain | null;
  label: string;
  target?: readonly [field: string, label: string];
  noProviderMessage?: string;
  serverOnly?: true;
}

export const PROVIDER_KINDS = {
  storage: { domain: 'storage', label: 'Storage', target: ['endpoint', 'S3 endpoint'] },
  auth: { domain: 'auth', label: 'Sign-in' },
  'ai.llm': {
    domain: 'llm',
    label: 'LLM',
    target: ['baseUrl', 'LLM base URL'],
    noProviderMessage:
      'No assistant (LLM) provider is configured. Add one in Settings to use the assistant.',
  },
  'ai.vision': {
    domain: 'vlm',
    label: 'VLM',
    target: ['baseUrl', 'VLM base URL'],
    noProviderMessage:
      'No receipt-scanning provider is configured. Add one in Settings to scan receipts.',
  },
  import: { domain: null, label: 'Import' },
  geo: {
    domain: 'geo',
    label: 'Geocoder',
    target: ['baseUrl', 'Geocoder base URL'],
    noProviderMessage:
      'No place finder is configured. Add one in Settings › Location to name places.',
  },
  database: { domain: null, label: 'Database', serverOnly: true },
} as const satisfies Record<Capability, KindSpec>;

type Kinds = typeof PROVIDER_KINDS;

export type DefaultProviderCapability = {
  [C in Capability]: Kinds[C] extends { noProviderMessage: string } ? C : never;
}[Capability];

export type ProviderDefaults = Partial<Record<DefaultProviderCapability, string | null>>;

const CAPABILITIES = Object.keys(PROVIDER_KINDS) as Capability[];

export const DEFAULT_PROVIDER_CAPABILITIES = CAPABILITIES.filter(
  (capability): capability is DefaultProviderCapability =>
    'noProviderMessage' in PROVIDER_KINDS[capability]
) as [DefaultProviderCapability, ...DefaultProviderCapability[]];

export const PROVIDER_DOMAINS = [
  ...new Set(CAPABILITIES.flatMap((capability) => PROVIDER_KINDS[capability].domain ?? [])),
] as [ProviderDomain, ...ProviderDomain[]];

export function kindOfDomain(domain: string): Kinds[Capability] | undefined {
  return CAPABILITIES.map((capability) => PROVIDER_KINDS[capability]).find(
    (kind) => kind.domain === domain
  );
}
