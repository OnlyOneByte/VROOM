import { SIGN_IN_PROVIDERS } from '../auth/providers/registry';
import { IMPORT_PROVIDERS } from '../expenses/import-mapping-presets';
import {
  type AnyProviderDescriptor,
  type Capability,
  type CatalogEntry,
  toCatalogEntries,
} from './descriptor';
import { DATABASE_PROVIDERS } from './domains/database/registry';
import { GEO_PROVIDERS } from './domains/geo/registry';
import { LLM_PROVIDERS } from './domains/llm/registry';
import { STORAGE_PROVIDERS } from './domains/storage/registry';
import { BUILTIN_VISION_PROVIDERS, VISION_PROVIDERS } from './domains/vlm/registry';
import { PROVIDER_KINDS } from './kinds';

type DescriptorTable = Record<string, AnyProviderDescriptor>;

interface KindRegistry {
  descriptors: DescriptorTable;
  userRows?: DescriptorTable;
}

export const PROVIDER_REGISTRIES: Record<Capability, KindRegistry> = {
  storage: { descriptors: STORAGE_PROVIDERS, userRows: STORAGE_PROVIDERS },
  auth: { descriptors: SIGN_IN_PROVIDERS },
  'ai.llm': { descriptors: LLM_PROVIDERS, userRows: LLM_PROVIDERS },
  'ai.vision': {
    descriptors: { ...VISION_PROVIDERS, ...BUILTIN_VISION_PROVIDERS },
    userRows: VISION_PROVIDERS,
  },
  import: { descriptors: IMPORT_PROVIDERS },
  geo: { descriptors: GEO_PROVIDERS, userRows: GEO_PROVIDERS },
  database: { descriptors: DATABASE_PROVIDERS },
};

const CAPABILITIES = Object.keys(PROVIDER_KINDS) as Capability[];

export function providerCatalog(): CatalogEntry[] {
  return CAPABILITIES.flatMap((capability) =>
    toCatalogEntries(PROVIDER_REGISTRIES[capability].descriptors)
  );
}

export function userRowDescriptors(domain: string): DescriptorTable | undefined {
  const capability = CAPABILITIES.find((c) => PROVIDER_KINDS[c].domain === domain);
  return capability ? PROVIDER_REGISTRIES[capability].userRows : undefined;
}
