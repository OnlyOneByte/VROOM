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

export function decodeStoredCredentials(row: ProviderRow): unknown {
  let plaintext: string;
  try {
    plaintext = decrypt(row.credentials, secretContextOf(row));
  } catch (error) {
    throw new UnreadableCredentialsError(error instanceof Error ? error.message : undefined);
  }
  try {
    return JSON.parse(plaintext);
  } catch {
    throw new UnreadableCredentialsError();
  }
}

export function readStoredCredentials(row: ProviderRow): StoredCredentials {
  const parsed = decodeStoredCredentials(row);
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
  credentials?: 'declared' | 'always';
  checkCredentials?: (
    decoded: DecodedRow<ProviderDescriptor<Cap, Input, Instance, Features>>
  ) => void;
  outboundTargets?: (
    resolved: ResolvedRow<ProviderDescriptor<Cap, Input, Instance, Features>>
  ) => OutboundTarget[];
  input: (resolved: ResolvedRow<ProviderDescriptor<Cap, Input, Instance, Features>>) => Input;
}

export type ServerInstantiationSpec<Cap extends Capability, Input, Instance, Features> = Omit<
  InstantiationSpec<Cap, Input, Instance, Features>,
  'outboundTargets'
>;

export interface Instantiated<Cap extends Capability, Input, Instance, Features> {
  descriptor: ProviderDescriptor<Cap, Input, Instance, Features>;
  instance: Instance;
}

export function lookupDescriptor<D>(table: Record<string, D>, providerType: string): D | undefined {
  return Object.hasOwn(table, providerType) ? table[providerType] : undefined;
}

function readsStoredCredentials(
  descriptor: AnyProviderDescriptor,
  credentials: InstantiationSpec<Capability, unknown, unknown, unknown>['credentials']
): boolean {
  if (descriptor.scope !== 'user') return false;
  return (
    credentials === 'always' || descriptor.connect === 'oauth' || descriptor.secrets.length > 0
  );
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

interface DecodedRow<Descriptor> {
  row: ProviderRow;
  descriptor: Descriptor;
  credentials: StoredCredentials;
}

function describeRow<Cap extends Capability, Input, Instance, Features>(
  spec: ServerInstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow
): ProviderDescriptor<Cap, Input, Instance, Features> {
  const descriptor = spec.descriptorOf(row);
  if (!descriptor) throw new UnsupportedProviderError(spec.unsupported(row.providerType));
  return descriptor;
}

function decodeRow<Cap extends Capability, Input, Instance, Features>(
  spec: ServerInstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow,
  descriptor: ProviderDescriptor<Cap, Input, Instance, Features>
): DecodedRow<ProviderDescriptor<Cap, Input, Instance, Features>> {
  const credentials = readsStoredCredentials(descriptor, spec.credentials)
    ? (decodeStoredCredentials(row) as StoredCredentials)
    : {};
  const decoded = { row, descriptor, credentials };
  spec.checkCredentials?.(decoded);
  return decoded;
}

function configOf(row: ProviderRow): Record<string, unknown> {
  return (row.config ?? {}) as Record<string, unknown>;
}

function validatedInput<Cap extends Capability, Input, Instance, Features>(
  spec: ServerInstantiationSpec<Cap, Input, Instance, Features>,
  resolved: ResolvedRow<ProviderDescriptor<Cap, Input, Instance, Features>>
): { descriptor: ProviderDescriptor<Cap, Input, Instance, Features>; input: Input } {
  // Restored rows can bypass the create/PUT gate, so resolution must validate too.
  validateProviderConfig(resolved.descriptor, resolved.config, Object.keys(resolved.config));
  return { descriptor: resolved.descriptor, input: spec.input(resolved) };
}

export async function resolveProviderInput<Cap extends Capability, Input, Instance, Features>(
  spec: InstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow
): Promise<{ descriptor: ProviderDescriptor<Cap, Input, Instance, Features>; input: Input }> {
  const decoded = decodeRow(spec, row, describeRow(spec, row));
  const outbound =
    decoded.descriptor.scope === 'user'
      ? await privateEndpointPolicyFor(row.userId)
      : BLOCK_PRIVATE;
  const resolved = { ...decoded, outbound, config: configOf(row) };
  await enforceOutboundPolicy(spec.outboundTargets?.(resolved) ?? [], outbound);
  return validatedInput(spec, resolved);
}

export async function instantiateProvider<Cap extends Capability, Input, Instance, Features>(
  spec: InstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow
): Promise<Instantiated<Cap, Input, Instance, Features>> {
  const { descriptor, input } = await resolveProviderInput(spec, row);
  return { descriptor, instance: descriptor.create(input) };
}

export function instantiateServerProvider<Cap extends Capability, Input, Instance, Features>(
  spec: ServerInstantiationSpec<Cap, Input, Instance, Features>,
  row: ProviderRow
): Instantiated<Cap, Input, Instance, Features> {
  const descriptor = describeRow(spec, row);
  if (descriptor.scope !== 'server') {
    throw new UnsupportedProviderError(spec.unsupported(row.providerType));
  }
  const decoded = decodeRow(spec, row, descriptor);
  const resolved = { ...decoded, outbound: BLOCK_PRIVATE, config: configOf(row) };
  const { input } = validatedInput(spec, resolved);
  return { descriptor, instance: descriptor.create(input) };
}
