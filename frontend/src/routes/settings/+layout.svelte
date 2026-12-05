<script lang="ts">
	import type { Snippet } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { currentAnchorId } from '#lib/components/settings/anchor-id.ts';
	import { logLoadFailure } from '#lib/utils/error-handling.ts';
	import { routes } from '#lib/routes.ts';
	import { cn } from '#lib/utils.ts';

	let { children }: { children: Snippet } = $props();

	const aside = import('#lib/components/settings/SettingsAside.svelte');
	aside.catch(error => logLoadFailure(error, "Couldn't load settings search and the list"));

	let isHub = $derived(page.url.pathname.replace(/\/$/, '') === resolve(routes.settings));

	let stopLanding: (() => void) | undefined;
	let navigation = 0;

	afterNavigate(({ type, from, to }) => {
		const sameSpot = from?.url.pathname === to?.url.pathname && from?.url.hash === to?.url.hash;
		if (from && sameSpot) return;
		stopLanding?.();
		stopLanding = undefined;
		const current = ++navigation;
		const id = currentAnchorId();
		if (!id || type === 'popstate') return;
		import('#lib/components/settings/settings-anchor.ts').then(
			({ landOnAnchor }) => {
				if (current === navigation) stopLanding = landOnAnchor(id);
			},
			error => logLoadFailure(error, "Couldn't move to the setting")
		);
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
		{#await aside}
			<div class="h-11.5" aria-hidden="true" data-testid="settings-aside-loading"></div>
		{:then { default: SettingsAside }}
			<SettingsAside {isHub} />
		{:catch}
			<p class="text-sm text-destructive" role="alert" data-testid="settings-aside-load-error">
				Couldn't load settings search and the list. Check your connection and reload.
			</p>
		{/await}
	</aside>
	<div class={cn('min-w-0', isHub && 'hidden lg:block')}>
		{@render children()}
	</div>
</div>
