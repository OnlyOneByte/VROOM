import { SIGN_IN_PROVIDERS } from '../auth/providers/registry';
import { IMPORT_PROVIDERS } from '../expenses/import-mapping-presets';
import {
  type AnyProviderDescriptor,
  type Capability,
  type CatalogEntry,
  toCatalogEntries,
} from './descriptor';
import { DATABASE_PROVIDERS } from './domains/database/registry';
import { GEO_PROVIDERS, getGeoProvider } from './domains/geo/registry';
import { getLlmProvider, LLM_PROVIDERS } from './domains/llm/registry';
import { getStorageProviderRegistry, STORAGE_PROVIDERS } from './domains/storage/registry';
import { BUILTIN_VISION_PROVIDERS, getVlmProvider, VISION_PROVIDERS } from './domains/vlm/registry';
import {
  type HealthVerdict,
  probeAssistant,
  probeGeo,
  probeStorage,
  probeVision,
} from './health-probes';
import { instantiateProvider, lookupDescriptor, type ProviderRow } from './instantiate';
import { PROVIDER_KINDS } from './kinds';

type DescriptorTable = Record<string, AnyProviderDescriptor>;

export interface KindHealthCheck {
  run: (row: ProviderRow) => Promise<HealthVerdict>;
  unsupportedTypeFails?: true;
}

export interface KindRegistry {
  descriptors: DescriptorTable;
  userRows?: DescriptorTable;
  instantiate?: (row: ProviderRow) => Promise<unknown>;
  healthCheck?: KindHealthCheck;
}

function probed<Instance>(
  instantiate: (row: ProviderRow) => Promise<Instance>,
  probe: (instance: Instance) => Promise<HealthVerdict>,
  options: Omit<KindHealthCheck, 'run'> = {}
): Pick<KindRegistry, 'instantiate' | 'healthCheck'> {
  return {
    instantiate,
    healthCheck: { ...options, run: async (row) => probe(await instantiate(row)) },
  };
}

const SIGN_IN_INSTANTIATION = {
  descriptorOf: (row: ProviderRow) => lookupDescriptor(SIGN_IN_PROVIDERS, row.providerType),
  unsupported: (providerType: string) => `Unsupported sign-in provider: ${providerType}`,
  input: () => undefined,
};

export const PROVIDER_REGISTRIES: Record<Capability, KindRegistry> = {
  storage: {
    descriptors: STORAGE_PROVIDERS,
    userRows: STORAGE_PROVIDERS,
    ...probed((row) => getStorageProviderRegistry().createProviderInstance(row), probeStorage),
  },
  auth: {
    descriptors: SIGN_IN_PROVIDERS,
    instantiate: async (row) => (await instantiateProvider(SIGN_IN_INSTANTIATION, row)).instance,
  },
  'ai.llm': {
    descriptors: LLM_PROVIDERS,
    userRows: LLM_PROVIDERS,
    ...probed(getLlmProvider, probeAssistant, { unsupportedTypeFails: true }),
  },
  'ai.vision': {
    descriptors: { ...VISION_PROVIDERS, ...BUILTIN_VISION_PROVIDERS },
    userRows: VISION_PROVIDERS,
    ...probed(getVlmProvider, probeVision, { unsupportedTypeFails: true }),
  },
  import: { descriptors: IMPORT_PROVIDERS },
  geo: {
    descriptors: GEO_PROVIDERS,
    userRows: GEO_PROVIDERS,
    ...probed(async (row) => (await getGeoProvider(row)).provider, probeGeo),
  },
  database: { descriptors: DATABASE_PROVIDERS },
};

const CAPABILITIES = Object.keys(PROVIDER_KINDS) as Capability[];

export function providerCatalog(): CatalogEntry[] {
  return CAPABILITIES.flatMap((capability) =>
    toCatalogEntries(PROVIDER_REGISTRIES[capability].descriptors)
  );
}

export function kindRegistryFor(domain: string): KindRegistry | undefined {
  const capability = CAPABILITIES.find((c) => PROVIDER_KINDS[c].domain === domain);
  return capability ? PROVIDER_REGISTRIES[capability] : undefined;
}

export function userRowDescriptors(domain: string): DescriptorTable | undefined {
  return kindRegistryFor(domain)?.userRows;
}
