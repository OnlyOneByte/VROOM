import { type ProviderRow, resolveProviderInput } from '../../instantiate';
import { LLM_INSTANTIATION } from '../llm/registry';
import { VLM_INSTANTIATION } from '../vlm/registry';
import type { ModelProviderSettings } from './model-descriptor';
import type { ModelDomainLabel } from './model-transport';

export type { ModelProviderSettings } from './model-descriptor';

export async function resolveModelSettings(
  row: ProviderRow,
  domain: ModelDomainLabel
): Promise<ModelProviderSettings> {
  const resolved =
    domain === 'LLM'
      ? await resolveProviderInput(LLM_INSTANTIATION, row)
      : await resolveProviderInput(VLM_INSTANTIATION, row);
  return resolved.input;
}
