<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { hasAdminAccess } from '#lib/utils/admin-access.ts';
	import { cn } from '#lib/utils.ts';
	import { logLoadFailure } from '#lib/utils/error-handling.ts';
	import { currentAnchorId } from '#lib/components/settings/anchor-id.ts';
	import {
		searchSettings,
		type SettingsEntry
	} from '#lib/components/settings/settings-search-index.ts';

	let {
		uid,
		query = $bindable(),
		onkeydown = $bindable(),
		activeId = $bindable(),
		expanded = $bindable(),
		beforeOpen
	}: {
		uid: string;
		query: string;
		onkeydown?: (_event: KeyboardEvent) => void;
		activeId?: string;
		expanded?: boolean;
		beforeOpen: () => Promise<void>;
	} = $props();

	let canAdmin = $state(false);
	let canCommunity = $derived(settingsStore.settings?.communityStatsMode !== 'off');

	onMount(() => {
		void signupApi
			.serverRules()
			.then(rules => (canAdmin = hasAdminAccess(rules)))
			.catch(() => (canAdmin = false));
	});

	let active = $state(0);
	let lastQuery = '';
	let results = $derived(searchSettings(query, { admin: canAdmin, community: canCommunity }));
	let searching = $derived(query.trim() !== '');
	let activeEntry = $derived<SettingsEntry | undefined>(results[active]);

	$effect.pre(() => {
		if (query !== lastQuery) {
			lastQuery = query;
			active = 0;
		}
	});

	$effect(() => {
		activeId = searching && activeEntry ? `${uid}-${activeEntry.id}` : undefined;
		expanded = searching && results.length > 0;
	});

	function hrefOf(entry: SettingsEntry): string {
		return `${resolve(entry.path)}${entry.hash ? `#${entry.hash}` : ''}`;
	}

	async function open(entry: SettingsEntry) {
		const hash = entry.hash;
		const here = location.pathname === resolve(entry.path) && currentAnchorId() === hash;
		await beforeOpen();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the path is resolved; only the setting's anchor is added
		await goto(hrefOf(entry));
		if (!here || !hash) return;
		import('#lib/components/settings/settings-anchor.ts').then(
			({ landOnAnchor }) => landOnAnchor(hash),
			error => logLoadFailure(error, "Couldn't move to the setting")
		);
	}

	onkeydown = (event: KeyboardEvent) => {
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
		}
	};
</script>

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
