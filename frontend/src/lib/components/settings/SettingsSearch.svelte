<script lang="ts">
	import { untrack } from 'svelte';
	import { page } from '$app/state';
	import { Search } from '@lucide/svelte';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { replaceQuery } from '#lib/utils/url-state.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';

	let { query = $bindable('') }: { query?: string } = $props();

	const uid = $props.id();
	const URL_WRITE_DELAY_MS = 300;

	let qInUrl = untrack(() => page.url.searchParams.get('q')?.trim() ?? '');
	if (qInUrl) query = qInUrl;

	let wanted = $state(qInUrl !== '');
	const results = lazyChunk(
		() => import('#lib/components/settings/SettingsSearchResults.svelte'),
		"Couldn't load settings search"
	);

	let handleKey = $state<((_event: KeyboardEvent) => void) | undefined>();
	let activeId = $state<string | undefined>();
	let expanded = $state(false);

	$effect.pre(() => {
		const q = page.url.searchParams.get('q')?.trim() ?? '';
		if (q === qInUrl) return;
		qInUrl = q;
		untrack(() => {
			query = q;
			if (q) wanted = true;
		});
	});

	$effect(() => {
		const q = query.trim();
		if (q === qInUrl) return;
		const timer = setTimeout(() => {
			qInUrl = q;
			void replaceQuery({ q: q || null }, page.url);
		}, URL_WRITE_DELAY_MS);
		return () => clearTimeout(timer);
	});

	async function writeQueryNow() {
		const q = query.trim();
		if (q === qInUrl) return;
		qInUrl = q;
		await replaceQuery({ q: q || null }, page.url);
	}
</script>

<div class="space-y-2" role="search">
	<div class="relative">
		<Search
			class="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted-foreground"
			aria-hidden="true"
		/>
		<label for="settings-search" class="sr-only">Search settings</label>
		<Input
			id="settings-search"
			type="text"
			role="combobox"
			autocomplete="off"
			placeholder="Search settings"
			class="h-11 pl-9"
			aria-expanded={expanded}
			aria-controls="{uid}-results"
			aria-autocomplete="list"
			aria-activedescendant={activeId}
			bind:value={query}
			onfocus={() => (wanted = true)}
			oninput={() => (wanted = true)}
			onkeydown={event => {
				wanted = true;
				handleKey?.(event);
			}}
		/>
	</div>
	{#if wanted}
		{#await results.promise then { default: SettingsSearchResults }}
			<SettingsSearchResults
				{uid}
				bind:query
				bind:onkeydown={handleKey}
				bind:activeId
				bind:expanded
				beforeOpen={writeQueryNow}
			/>
		{:catch}
			{#if query.trim()}
				<p class="text-sm text-destructive" role="alert" data-testid="settings-search-load-error">
					{results.message}
				</p>
			{/if}
		{/await}
	{/if}
</div>
