import type { Component } from 'svelte';
import LogIn from '@lucide/svelte/icons/log-in';
import GoogleLogo from '#lib/components/icons/GoogleLogo.svelte';
import GitHubLogo from '#lib/components/icons/GitHubLogo.svelte';
import { capitalize } from '#lib/utils/formatters.ts';

type AuthIcon = Component<{ class?: string }>;

const AUTH_PROVIDER_ICONS: Record<string, AuthIcon> = {
	google: GoogleLogo,
	github: GitHubLogo
};

const AUTH_PROVIDER_NAMES: Record<string, string> = {
	google: 'Google',
	github: 'GitHub',
	oidc: 'Single sign-on'
};

export function authProviderName(
	providerId: string,
	known: readonly { id: string; displayName: string }[] = []
): string {
	return (
		known.find(p => p.id === providerId)?.displayName ??
		AUTH_PROVIDER_NAMES[providerId] ??
		capitalize(providerId)
	);
}

export function authProviderHasLogo(providerId: string): boolean {
	return Object.hasOwn(AUTH_PROVIDER_ICONS, providerId);
}

export function authProviderIcon(providerId: string): AuthIcon {
	return authProviderHasLogo(providerId)
		? (AUTH_PROVIDER_ICONS[providerId] as AuthIcon)
		: (LogIn as unknown as AuthIcon);
}
