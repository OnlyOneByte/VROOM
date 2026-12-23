import type { UserProvider } from '../../db/schema';
import { ValidationError } from '../../errors';
import { decrypt, secretContextOf } from '../../utils/encryption';
import {
  assertSafeOutboundUrl,
  BLOCK_PRIVATE,
  explainRefusal,
  type PrivateEndpointPolicy,
  privateEndpointPolicyFor,
} from '../../utils/outbound-url';
import {
  type AnyProviderDescriptor,
  type Capability,
  type ProviderDescriptor,
  validateProviderConfig,
} from './descriptor';

export type ProviderRow = Pick<
  UserProvider,
  'id' | 'userId' | 'domain' | 'providerType' | 'credentials' | 'config'
>;

export type StoredCredentials = Record<string, unknown>;

export class UnreadableCredentialsError extends Error {
  constructor(reason = 'Stored provider credentials are not a JSON object') {
    super(reason);
    this.name = 'UnreadableCredentialsError';
  }
}

export class UnsupportedProviderError extends ValidationError {}

export function readStoredCredentials(row: ProviderRow): StoredCredentials {
  let plaintext: string;
  try {
    plaintext = decrypt(row.credentials, secretContextOf(row));
  } catch (error) {
    throw new UnreadableCredentialsError(error instanceof Error ? error.message : undefined);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new UnreadableCredentialsError();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UnreadableCredentialsError();
  }
  return parsed as StoredCredentials;
}

export interface ResolvedRow<Descriptor> {
  row: ProviderRow;
  descriptor: Descriptor;
  credentials: StoredCredentials;
  outbound: PrivateEndpointPolicy;
  config: Record<string, unknown>;
}

export interface OutboundTarget {
  url: unknown;
  label: string;
}

export interface InstantiationSpec<Cap extends Capability, Input, Instance, Features> {
  descriptorOf: (
    row: ProviderRow
  ) => ProviderDescriptor<Cap, Input, Instance, Features> | undefined;
  unsupported: (providerType: string) => string;
  outboundTargets?: (
    resolved: ResolvedRow<ProviderDescriptor<Cap, Input, Instance, Features>>
  ) => OutboundTarget[];
  input: (resolved: ResolvedRow<ProviderDescriptor<Cap, Input, Instance, Features>>) => Input;
}

export interface Instantiated<Cap extends Capability, Input, Instance, Features> {
  descriptor: ProviderDescriptor<Cap, Input, Instance, Features>;
  instance: Instance;
}

export function lookupDescriptor<D>(table: Record<string, D>, providerType: string): D | undefined {
  return Object.hasOwn(table, providerType) ? table[providerType] : undefined;
}

function storesSecrets(descriptor: AnyProviderDescriptor): boolean {
  return (
    descriptor.scope === 'user' && (descriptor.connect === 'oauth' || descriptor.secrets.length > 0)
  );
}

function reachesOwnerTargets(descriptor: AnyProviderDescriptor): boolean {
  return descriptor.scope === 'user';
}

export async function enforceOutboundPolicy(
  targets: OutboundTarget[],
  outbound: PrivateEndpointPolicy
): Promise<void> {
  try {
    for (const { url, label } of targets) {
      if (typeof url === 'string') assertSafeOutboundUrl(url, label, outbound);
    }
  } catch (error) {
    throw await explainRefusal(error);
  }
}

export async function resolveProviderInput<Cap extends Capability, Input, Instance, Features>(
  spec: InstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow
): Promise<{ descriptor: ProviderDescriptor<Cap, Input, Instance, Features>; input: Input }> {
  const descriptor = spec.descriptorOf(row);
  if (!descriptor) throw new UnsupportedProviderError(spec.unsupported(row.providerType));
  const credentials = storesSecrets(descriptor) ? readStoredCredentials(row) : {};
  const outbound = reachesOwnerTargets(descriptor)
    ? await privateEndpointPolicyFor(row.userId)
    : BLOCK_PRIVATE;
  const config = (row.config ?? {}) as Record<string, unknown>;
  const resolved = { row, descriptor, credentials, outbound, config };
  await enforceOutboundPolicy(spec.outboundTargets?.(resolved) ?? [], outbound);
  // Restored rows can bypass the create/PUT gate, so resolution must validate too.
  validateProviderConfig(descriptor, config, Object.keys(config));
  return { descriptor, input: spec.input(resolved) };
}

export async function instantiateProvider<Cap extends Capability, Input, Instance, Features>(
  spec: InstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow
): Promise<Instantiated<Cap, Input, Instance, Features>> {
  const { descriptor, input } = await resolveProviderInput(spec, row);
  return { descriptor, instance: descriptor.create(input) };
}
