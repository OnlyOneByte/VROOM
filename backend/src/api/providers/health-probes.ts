import type { GeoProvider } from './domains/geo/geo-provider';
import type { LlmProvider } from './domains/llm/llm-provider';
import type { StorageProvider } from './domains/storage/storage-provider';
import type { VlmProvider } from './domains/vlm/vlm-provider';
import type { HealthCode } from './provider-status';

export type HealthVerdict = 'connected' | HealthCode;

const HEALTH_CHECK_POINT = { latE6: 51_477_900, lngE6: -1_500 };
export const HEALTH_CHECK_IMAGE = {
  data: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoPo33UrYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAMpT0sIcNbcEAAAAAElFTkSuQmCC',
    'base64'
  ),
  mimeType: 'image/png',
};

const connectedIf = (answered: boolean): HealthVerdict => (answered ? 'connected' : 'config');

export async function probeStorage(provider: StorageProvider): Promise<HealthVerdict> {
  return (await provider.healthCheck()) ? 'connected' : 'unreachable';
}

export async function probeGeo(provider: GeoProvider): Promise<HealthVerdict> {
  await provider.reverse({ ...HEALTH_CHECK_POINT, lang: 'en', limit: 1 });
  return 'connected';
}

export async function probeAssistant(provider: LlmProvider): Promise<HealthVerdict> {
  const reply = await provider.chat({
    messages: [{ role: 'user', content: 'Reply with OK.' }],
    tools: [],
  });
  return connectedIf((reply.text ?? '').trim() !== '' || (reply.toolCalls?.length ?? 0) > 0);
}

export async function probeVision(provider: VlmProvider): Promise<HealthVerdict> {
  const raw = await provider.extractReceipt(HEALTH_CHECK_IMAGE);
  return connectedIf(typeof raw === 'string' ? raw.trim() !== '' : Object.keys(raw).length > 0);
}
