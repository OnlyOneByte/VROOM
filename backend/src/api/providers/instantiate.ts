import type { UserProvider } from '../../db/schema';
import { ValidationError } from '../../errors';
import {
  explainRefusal,
  type PrivateEndpointPolicy,
  privateEndpointPolicyFor,
} from '../../utils/outbound-url';
import { type Capability, type ProviderDescriptor, validateProviderConfig } from './descriptor';

export type OutboundPolicy = () => Promise<PrivateEndpointPolicy>;

export interface InstantiationSpec<Cap extends Capability, Input, Instance, Features> {
  descriptorOf: (
    row: UserProvider
  ) => ProviderDescriptor<Cap, Input, Instance, Features> | undefined;
  unsupported: (providerType: string) => string;
  input: (
    row: UserProvider,
    descriptor: ProviderDescriptor<Cap, Input, Instance, Features>,
    outbound: OutboundPolicy
  ) => Input | Promise<Input>;
}

export interface Instantiated<Cap extends Capability, Input, Instance, Features> {
  descriptor: ProviderDescriptor<Cap, Input, Instance, Features>;
  instance: Instance;
}

export function lookupDescriptor<D>(table: Record<string, D>, providerType: string): D | undefined {
  return Object.hasOwn(table, providerType) ? table[providerType] : undefined;
}

function lazyPolicy(ownerId: string): OutboundPolicy {
  let policy: Promise<PrivateEndpointPolicy> | undefined;
  return () => {
    policy ??= privateEndpointPolicyFor(ownerId);
    return policy;
  };
}

// Restored rows can bypass the create/PUT gate, so resolution must validate too.
export async function instantiateProvider<Cap extends Capability, Input, Instance, Features>(
  spec: InstantiationSpec<Cap, Input, Instance, Features>,
  row: UserProvider
): Promise<Instantiated<Cap, Input, Instance, Features>> {
  const descriptor = spec.descriptorOf(row);
  if (!descriptor) throw new ValidationError(spec.unsupported(row.providerType));
  let instance: Instance;
  try {
    instance = descriptor.create(await spec.input(row, descriptor, lazyPolicy(row.userId)));
  } catch (error) {
    throw await explainRefusal(error);
  }
  const config = row.config as Record<string, unknown> | null;
  validateProviderConfig(descriptor, config, Object.keys(config ?? {}));
  return { descriptor, instance };
}
