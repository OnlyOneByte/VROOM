import { apiClient } from './api-client';
import type { AuthMeResponse } from '../types/index.js';

export interface PushSubscribeInput {
	endpoint: string;
	keys: { p256dh: string; auth: string };
	userAgent?: string;
}

export type VapidKeyStatus =
	{ enabled: true; publicKey: string } | { enabled: false; publicKey: null };

export const pushApi = {
	async getVapidPublicKey(signal?: AbortSignal): Promise<VapidKeyStatus> {
		return apiClient.get<VapidKeyStatus>('/push/vapid-public-key', { signal });
	},

	async subscribe(input: PushSubscribeInput, signal?: AbortSignal): Promise<{ id: string }> {
		return apiClient.post<{ id: string }>('/push/subscribe', input, { signal });
	},

	async unsubscribe(
		endpoint: string,
		{ sessionEnding = false }: { sessionEnding?: boolean } = {}
	): Promise<{ removed: boolean }> {
		return apiClient.delete<{ removed: boolean }>('/push/subscribe', {
			body: { endpoint },
			sessionEnding
		});
	},

	async sessionUserId(signal?: AbortSignal): Promise<string> {
		const session = await apiClient.get<AuthMeResponse>('/auth/me', { signal, fresh: true });
		return session.user.id;
	}
};
