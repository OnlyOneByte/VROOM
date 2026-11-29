<script lang="ts">
	import { onMount } from 'svelte';
	import { Link, LogIn, LogOut, Unlink } from '@lucide/svelte';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { authApi, type AccountEvent } from '#lib/services/auth-api.ts';
	import { capitalize, formatCompactRelativeTime } from '#lib/utils/formatters.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		providers: { id: string; displayName: string }[];
	}

	let { providers }: Props = $props();

	let events = $state<AccountEvent[]>([]);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let list = $state<HTMLElement | null>(null);

	export async function load() {
		try {
			events = await authApi.getAccountEvents();
			loadError = null;
		} catch (err) {
			loadError = userFacingErrorMessage(err);
		} finally {
			isLoading = false;
		}
	}

	onMount(load);

	const ICONS = {
		signed_in_new_browser: LogIn,
		method_linked: Link,
		method_unlinked: Unlink,
		session_ended: LogOut,
		other_sessions_ended: LogOut
	};

	function methodName(id: string | null) {
		if (!id) return 'a sign-in method';
		return providers.find(p => p.id === id)?.displayName ?? capitalize(id);
	}

	function titleOf(event: AccountEvent) {
		switch (event.kind) {
			case 'signed_in_new_browser':
				return 'Signed in from a new browser';
			case 'method_linked':
				return `Linked ${methodName(event.signInMethod)}`;
			case 'method_unlinked':
				return `Unlinked ${methodName(event.signInMethod)}`;
			case 'session_ended':
				return 'Ended a session';
			case 'other_sessions_ended':
				return 'Signed out everywhere else';
			default:
				return 'Account change';
		}
	}

	function detailOf(event: AccountEvent) {
		if (event.kind === 'other_sessions_ended') {
			return event.count === 1 ? '1 other session' : `${event.count ?? 0} other sessions`;
		}
		if (event.kind === 'method_linked' || event.kind === 'method_unlinked') return '';
		return [
			event.device ?? 'Unknown browser',
			event.kind === 'signed_in_new_browser' && event.signInMethod
				? `with ${methodName(event.signInMethod)}`
				: '',
			event.network ? `Network ${event.network}` : ''
		]
			.filter(Boolean)
			.join(' · ');
	}

	const whenOf = (event: AccountEvent) =>
		formatCompactRelativeTime(new Date(event.occurredAt * 1000));
</script>

<Card variant="section">
	<CardHeader>
		<CardTitle level={2} class="text-base">Recent activity</CardTitle>
		<CardDescription>Security changes to your account in the last 90 days.</CardDescription>
	</CardHeader>
	<CardContent class="space-y-3">
		<span class="sr-only" role="status">{isLoading ? 'Loading recent activity' : ''}</span>
		{#if loadError}
			<LoadErrorCard
				compact
				title="Couldn't load your recent activity"
				message={loadError}
				onRetry={load}
				onRecovered={() => list?.focus()}
			/>
		{:else if isLoading}
			<div class="space-y-2" aria-hidden="true">
				<Skeleton class="h-14 w-full" />
				<Skeleton class="h-14 w-full" />
			</div>
		{:else if events.length === 0}
			<p bind:this={list} tabindex="-1" class="text-sm text-muted-foreground outline-none">
				Nothing yet. New-browser sign-ins, linked or unlinked sign-in methods, and ended sessions
				show up here.
			</p>
		{:else}
			<ul bind:this={list} class="divide-y outline-none" aria-label="Recent activity" tabindex="-1">
				{#each events as event (event.id)}
					{@const Icon = ICONS[event.kind] ?? LogIn}
					<li class="flex min-h-14 items-center gap-3 py-2">
						<div class="grid size-9 shrink-0 place-items-center rounded-full bg-sunk">
							<Icon class="size-5 text-muted-foreground" aria-hidden="true" />
						</div>
						<div class="min-w-0 flex-1">
							<p class="flex flex-wrap items-baseline justify-between gap-x-3 text-sm font-medium">
								<span>{titleOf(event)}</span>
								<span class="text-sm font-normal text-muted-foreground">{whenOf(event)}</span>
							</p>
							{#if detailOf(event)}
								<p class="text-sm text-muted-foreground">{detailOf(event)}</p>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</CardContent>
</Card>
