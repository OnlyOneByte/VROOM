<script lang="ts">
	import { onMount } from 'svelte';
	import { Ellipsis, Link, LogIn, LogOut, Shield, ShieldAlert, LinkBroken } from '@lucide/svelte';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import {
		AlertDialog,
		AlertDialogCancel,
		AlertDialogContent,
		AlertDialogDescription,
		AlertDialogFooter,
		AlertDialogHeader,
		AlertDialogTitle
	} from '#lib/components/ui/alert-dialog/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { authApi, type AccountEvent } from '#lib/services/auth-api.ts';
	import { formatCompactRelativeTime, formatDateWith } from '#lib/utils/formatters.ts';
	import { authProviderName } from '#lib/constants/auth-providers.ts';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		providers: { id: string; displayName: string }[];
		onChange?: () => void;
	}

	let { providers, onChange }: Props = $props();

	let disowned = $state<AccountEvent | null>(null);
	let disownOpen = $state(false);
	let working = $state(false);

	let events = $state<AccountEvent[]>([]);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let list = $state<HTMLElement | null>(null);

	export async function load() {
		try {
			events = await authApi.getAccountEvents();
			loadError = null;
		} catch (err) {
			logLoadFailure(err, 'load recent activity');
			loadError = userFacingErrorMessage(err);
		} finally {
			isLoading = false;
		}
	}

	onMount(load);

	const ICONS = {
		signed_in_new_browser: LogIn,
		method_linked: Link,
		method_unlinked: LinkBroken,
		session_ended: LogOut,
		other_sessions_ended: LogOut,
		account_disabled: Shield,
		account_enabled: Shield,
		signed_out_by_admin: LogOut
	};

	function methodName(id: string | null) {
		if (!id) return 'a sign-in method';
		return authProviderName(id, providers);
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
				return 'Signed out a device';
			case 'other_sessions_ended':
				return 'Signed out everywhere else';
			case 'account_disabled':
				return 'An admin turned this account off';
			case 'account_enabled':
				return 'An admin turned this account back on';
			case 'signed_out_by_admin':
				return 'An admin signed this account out everywhere';
			default:
				return 'Account change';
		}
	}

	function detailOf(event: AccountEvent) {
		switch (event.kind) {
			case 'other_sessions_ended':
				if (event.count === null) return '';
				return event.count === 1 ? '1 other device' : `${event.count} other devices`;
			case 'account_disabled':
			case 'signed_out_by_admin':
				if (!event.count) return '';
				return event.count === 1 ? 'Signed out 1 device' : `Signed out ${event.count} devices`;
			case 'signed_in_new_browser':
			case 'session_ended':
				return [
					event.device ?? 'Unrecognized browser',
					event.kind === 'signed_in_new_browser' && event.signInMethod
						? `with ${methodName(event.signInMethod)}`
						: '',
					event.network ? `Network\u00a0${event.network}` : ''
				]
					.filter(Boolean)
					.join(' · ');
			default:
				return '';
		}
	}

	const dateOf = (event: AccountEvent) => new Date(event.occurredAt * 1000);
	const fullDateOf = (event: AccountEvent) =>
		formatDateWith(dateOf(event), { dateStyle: 'medium', timeStyle: 'short' });

	let menuFor = $state<string | null>(null);

	function askWasntYou(event: AccountEvent) {
		menuFor = null;
		disowned = event;
		disownOpen = true;
	}

	function backToRow(event: Event) {
		const trigger = disowned
			? list?.querySelector<HTMLElement>(`[data-event-menu="${CSS.escape(disowned.id)}"]`)
			: null;
		if (!trigger) return;
		event.preventDefault();
		trigger.focus();
	}

	async function act(run: () => Promise<unknown>, done: string, failed: string) {
		working = true;
		try {
			await run();
			appStore.showSuccess(done);
			disownOpen = false;
			onChange?.();
			await load();
		} catch (err) {
			appStore.showError(`${failed} ${userFacingErrorMessage(err)}`);
		} finally {
			working = false;
		}
	}

	const signOutThatBrowser = (event: AccountEvent) =>
		act(
			() => authApi.endSession(event.session?.id ?? ''),
			'That browser is signed out',
			"Couldn't sign out that browser."
		);

	const signOutEverywhereElse = () =>
		act(
			() => authApi.endOtherSessions(),
			'Signed out everywhere else',
			"Couldn't sign out your other devices."
		);
</script>

<Card variant="section">
	<CardHeader>
		<CardTitle
			level={2}
			id="recent-activity-title"
			tabindex={-1}
			class="w-fit rounded-sm text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
		>
			Recent activity
		</CardTitle>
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
				Nothing yet. Sign-ins from new browsers, linked or unlinked sign-in methods and signed-out
				devices show up here.
			</p>
		{:else}
			<ul bind:this={list} class="divide-y outline-none" aria-label="Recent activity" tabindex="-1">
				{#each events as event (event.id)}
					{@const Icon = ICONS[event.kind] ?? Shield}
					{@const askable =
						event.session?.current !== true &&
						event.kind !== 'account_disabled' &&
						event.kind !== 'account_enabled' &&
						event.kind !== 'signed_out_by_admin'}
					<li class="flex min-h-14 items-center gap-3 py-2">
						<div class="grid size-9 shrink-0 place-items-center rounded-full bg-sunk">
							<Icon class="size-5 text-muted-foreground" aria-hidden="true" />
						</div>
						<div class="min-w-0 flex-1">
							<p class="text-sm font-medium">{titleOf(event)}</p>
							<p class="text-sm text-muted-foreground">
								<time datetime={dateOf(event).toISOString()}>
									{formatCompactRelativeTime(dateOf(event))} · {fullDateOf(event)}
								</time>
							</p>
							{#if detailOf(event)}
								<p class="text-sm text-muted-foreground">{detailOf(event)}</p>
							{/if}
						</div>
						{#if askable}
							<Popover.Root
								bind:open={
									() => menuFor === event.id, (open: boolean) => (menuFor = open ? event.id : null)
								}
							>
								<Popover.Trigger>
									{#snippet child({ props })}
										<Button
											{...props}
											data-event-menu={event.id}
											variant="ghost"
											size="icon"
											class="shrink-0"
											aria-label="More for {titleOf(event)}, {formatCompactRelativeTime(
												dateOf(event)
											).toLowerCase()}"
										>
											<Ellipsis class="size-4" />
										</Button>
									{/snippet}
								</Popover.Trigger>
								<Popover.Content align="end" class="flex w-52 flex-col gap-1 p-1">
									<Button
										variant="ghost"
										class="h-10 w-full justify-start"
										onclick={() => askWasntYou(event)}
									>
										<ShieldAlert />
										Wasn't you?
									</Button>
								</Popover.Content>
							</Popover.Root>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</CardContent>
</Card>

<AlertDialog bind:open={disownOpen}>
	<AlertDialogContent onCloseAutoFocus={backToRow}>
		<AlertDialogHeader>
			<AlertDialogTitle>Wasn't you?</AlertDialogTitle>
			<AlertDialogDescription>
				{#if disowned?.session}
					Sign out the browser that did this, so it has to sign in again. If you don't recognize
					other devices either, sign out everywhere else. This device stays signed in.
				{:else}
					That browser is signed out now, or this change is older than VROOM's record of which
					browser made it. If you don't recognize other devices, sign out everywhere else. This
					device stays signed in.
				{/if}
			</AlertDialogDescription>
		</AlertDialogHeader>
		<AlertDialogFooter>
			<AlertDialogCancel disabled={working}>Cancel</AlertDialogCancel>
			<Button variant="outline" disabled={working} onclick={signOutEverywhereElse}>
				Sign out everywhere else
			</Button>
			{#if disowned?.session}
				{@const target = disowned}
				<Button variant="destructive" disabled={working} onclick={() => signOutThatBrowser(target)}>
					Sign out that browser
				</Button>
			{/if}
		</AlertDialogFooter>
	</AlertDialogContent>
</AlertDialog>
