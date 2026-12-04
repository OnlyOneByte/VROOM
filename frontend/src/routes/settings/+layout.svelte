<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import SettingsNav from '#lib/components/settings/SettingsNav.svelte';
	import SettingsSearch from '#lib/components/settings/SettingsSearch.svelte';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { providerApi } from '#lib/services/provider-api.ts';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { hasAdminAccess } from '#lib/utils/admin-access.ts';
	import { logLoadFailure } from '#lib/utils/error-handling.ts';
	import { landOn } from '#lib/utils/focus.ts';
	import { routes } from '#lib/routes.ts';
	import { cn } from '#lib/utils.ts';
	import type { UserProviderInfo } from '#lib/types/index.ts';

	let { children }: { children: Snippet } = $props();

	let isHub = $derived(page.url.pathname.replace(/\/$/, '') === resolve(routes.settings));
	let query = $state('');
	let searching = $derived(query.trim() !== '');

	let storageProviders = $state<UserProviderInfo[] | null>(null);
	let managesServer = $state(false);

	let storageSummary = $derived.by(() => {
		if (authStore.user?.demo) return 'not part of the demo';
		if (storageProviders === null) return 'couldn’t check';
		if (storageProviders.length === 0) return 'not set up';
		return storageProviders.map(p => p.displayName).join(' · ');
	});

	onMount(() => {
		void settingsStore.load();
		if (!authStore.user?.demo) {
			void providerApi
				.getProviders('storage')
				.then(list => (storageProviders = list))
				.catch(() => (storageProviders = null));
		}
		void signupApi
			.serverRules()
			.then(rules => (managesServer = hasAdminAccess(rules)))
			.catch(error => logLoadFailure(error, "Couldn't check server permissions"));
	});

	const ANCHOR_WAIT_MS = 5000;
	let stopLanding: (() => void) | undefined;

	function landOnAnchor(id: string): () => void {
		let stopPin: (() => void) | undefined;
		const tryLand = () => {
			const target = document.getElementById(id);
			if (!target) return false;
			stopPin = landOn(target);
			return true;
		};
		if (tryLand()) return () => stopPin?.();
		const observer = new MutationObserver(() => {
			if (tryLand()) observer.disconnect();
		});
		observer.observe(document.body, { childList: true, subtree: true });
		const timer = setTimeout(() => observer.disconnect(), ANCHOR_WAIT_MS);
		return () => {
			observer.disconnect();
			clearTimeout(timer);
			stopPin?.();
		};
	}

	afterNavigate(({ type }) => {
		stopLanding?.();
		stopLanding = undefined;
		const id = decodeURIComponent(location.hash.slice(1));
		if (!id || type === 'popstate') return;
		stopLanding = landOnAnchor(id);
	});
</script>

<div class="mx-auto w-full max-w-2xl lg:max-w-5xl">
	{#if isHub}
		<div class="mb-6">
			<PageHeader
				variant="display"
				title="Settings"
				description="Manage your preferences and data"
			/>
		</div>
	{/if}
</div>

<div
	class="mx-auto w-full max-w-2xl lg:grid lg:max-w-5xl lg:grid-cols-[18rem_minmax(0,1fr)] lg:items-start lg:gap-12"
>
	<aside class={cn('space-y-4 lg:sticky lg:top-24', !isHub && 'mb-6 lg:mb-0')}>
		<SettingsSearch
			bind:query
			canAdmin={managesServer}
			canCommunity={settingsStore.settings?.communityStatsMode !== 'off'}
		/>
		<div class={searching ? 'hidden' : cn(!isHub && 'hidden lg:block')}>
			<SettingsNav {storageSummary} {managesServer} />
		</div>
	</aside>
	<div class={cn('min-w-0', isHub && 'hidden lg:block')}>
		{@render children()}
	</div>
</div>
