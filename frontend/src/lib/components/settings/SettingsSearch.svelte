<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { Search } from '@lucide/svelte';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { replaceQuery } from '#lib/utils/url-state.ts';
	import { cn } from '#lib/utils.ts';
	import {
		searchSettings,
		type SettingsEntry
	} from '#lib/components/settings/settings-search-index.ts';

	let {
		canAdmin = false,
		canCommunity = false,
		query = $bindable('')
	}: { canAdmin?: boolean; canCommunity?: boolean; query?: string } = $props();

	const uid = $props.id();
	const URL_WRITE_DELAY_MS = 300;

	let qInUrl = untrack(() => page.url.searchParams.get('q')?.trim() ?? '');
	if (qInUrl) query = qInUrl;

	let active = $state(0);
	let results = $derived(searchSettings(query, { admin: canAdmin, community: canCommunity }));
	let searching = $derived(query.trim() !== '');
	let activeEntry = $derived<SettingsEntry | undefined>(results[active]);

	$effect.pre(() => {
		const q = page.url.searchParams.get('q')?.trim() ?? '';
		if (q === qInUrl) return;
		qInUrl = q;
		untrack(() => (query = q));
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

	$effect(() => {
		if (active >= results.length) active = Math.max(0, results.length - 1);
	});

	function hrefOf(entry: SettingsEntry): string {
		return `${resolve(entry.path)}${entry.hash ? `#${entry.hash}` : ''}`;
	}

	async function open(entry: SettingsEntry) {
		const q = query.trim();
		if (q !== qInUrl) {
			qInUrl = q;
			await replaceQuery({ q: q || null }, page.url);
		}
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the path is resolved; only the setting's anchor is added
		await goto(hrefOf(entry));
	}

	function onkeydown(event: KeyboardEvent) {
		if (event.key === 'ArrowDown' && results.length > 0) {
			event.preventDefault();
			active = (active + 1) % results.length;
		} else if (event.key === 'ArrowUp' && results.length > 0) {
			event.preventDefault();
			active = (active - 1 + results.length) % results.length;
		} else if (event.key === 'Enter' && activeEntry) {
			event.preventDefault();
			void open(activeEntry);
		} else if (event.key === 'Escape' && searching) {
			event.preventDefault();
			query = '';
			active = 0;
		}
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
			aria-expanded={searching && results.length > 0}
			aria-controls="{uid}-results"
			aria-autocomplete="list"
			aria-activedescendant={searching && activeEntry ? `${uid}-${activeEntry.id}` : undefined}
			bind:value={query}
			oninput={() => (active = 0)}
			{onkeydown}
		/>
	</div>
	{#if searching}
		<div
			id="{uid}-results"
			role="listbox"
			aria-label="Matching settings"
			class={cn(
				'divide-y overflow-hidden rounded-lg border bg-card',
				results.length === 0 && 'hidden'
			)}
		>
			{#each results as entry, i (entry.id)}
				<button
					id="{uid}-{entry.id}"
					type="button"
					role="option"
					aria-selected={i === active}
					tabindex="-1"
					class={cn(
						'flex min-h-12 w-full flex-col justify-center px-4 py-2 text-left',
						i === active && 'bg-sunk'
					)}
					onmousedown={event => event.preventDefault()}
					onclick={() => void open(entry)}
					onpointerenter={() => (active = i)}
				>
					<span class="text-sm font-medium">{entry.label}</span>
					<span class="text-xs text-muted-foreground">{entry.section}</span>
				</button>
			{/each}
		</div>
		<p class="text-sm text-muted-foreground" role="status">
			{#if results.length === 0}
				No settings match “{query.trim()}”. Try units, export or calendar.
			{:else}
				<span class="sr-only">
					{results.length}
					{results.length === 1 ? 'setting matches' : 'settings match'}
				</span>
			{/if}
		</p>
	{/if}
</div>
