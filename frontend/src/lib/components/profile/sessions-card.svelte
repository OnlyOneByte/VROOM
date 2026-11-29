<script lang="ts">
	import { onMount } from 'svelte';
	import { Monitor, Smartphone } from '@lucide/svelte';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import ConfirmDialog from '#lib/components/common/ConfirmDialog.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { authApi, type SignInSession } from '#lib/services/auth-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import {
		capitalize,
		formatCompactRelativeTime,
		formatRelativeTime
	} from '#lib/utils/formatters.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		providers: { id: string; displayName: string }[];
		onChange?: () => void;
	}

	let { providers, onChange }: Props = $props();

	let sessions = $state<SignInSession[]>([]);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let list = $state<HTMLUListElement | null>(null);
	let pendingEnd = $state<SignInSession | null>(null);
	let endConfirmOpen = $state(false);
	let othersConfirmOpen = $state(false);

	const others = $derived(sessions.filter(s => !s.current));

	export async function load() {
		try {
			sessions = await authApi.getSessions();
			loadError = null;
		} catch (err) {
			logLoadFailure(err, 'load sessions');
			loadError = userFacingErrorMessage(err);
		} finally {
			isLoading = false;
		}
	}

	onMount(load);

	const at = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000));

	function deviceOf(session: SignInSession) {
		return session.device ?? 'Unrecognised browser';
	}

	const iconOf = (session: SignInSession) =>
		/\b(iOS|Android)\b/.test(session.device ?? '') ? Smartphone : Monitor;

	function activity(session: SignInSession) {
		if (session.current) return 'Active now';
		const seen = at(session.lastSeenAt);
		return seen
			? `Last active ${formatCompactRelativeTime(seen).toLowerCase()}`
			: 'Last active not recorded';
	}

	function origin(session: SignInSession) {
		const started = at(session.createdAt);
		const method = session.signInMethod
			? (providers.find(p => p.id === session.signInMethod)?.displayName ??
				capitalize(session.signInMethod))
			: null;
		const signedIn = [
			started ? `Signed in ${formatRelativeTime(started).toLowerCase()}` : method && 'Signed in',
			method && `with ${method}`
		]
			.filter(Boolean)
			.join(' ');
		return [signedIn, session.network && `Network\u00a0${session.network}`]
			.filter(Boolean)
			.join(' · ');
	}

	function confirmEnd(session: SignInSession) {
		pendingEnd = session;
		endConfirmOpen = true;
	}

	const deviceCount = (n: number) => (n === 1 ? '1 other device' : `${n} other devices`);

	async function endSession(session: SignInSession) {
		try {
			await authApi.endSession(session.id);
		} catch (err) {
			appStore.showError(`Couldn't sign out that device. ${userFacingErrorMessage(err)}`);
			throw err;
		}
		sessions = sessions.filter(s => s.id !== session.id);
		appStore.showSuccess('Device signed out');
		onChange?.();
	}

	async function endOthers() {
		try {
			const ended = await authApi.endOtherSessions();
			sessions = sessions.filter(s => s.current);
			appStore.showSuccess(`Signed out ${deviceCount(ended)}`);
			onChange?.();
		} catch (err) {
			appStore.showError(`Couldn't sign out your other devices. ${userFacingErrorMessage(err)}`);
			throw err;
		}
	}

	function focusAfterEnding(event: Event) {
		if (sessions.some(s => s.id === pendingEnd?.id)) return;
		event.preventDefault();
		(list?.querySelector<HTMLElement>('[data-end-session]') ?? list)?.focus();
	}

	function focusAfterSigningOut(event: Event) {
		if (others.length > 0) return;
		event.preventDefault();
		list?.focus();
	}
</script>

<Card variant="section">
	<CardHeader>
		<CardTitle level={2} class="text-base">Sessions</CardTitle>
		<CardDescription>Where you're signed in to VROOM right now.</CardDescription>
	</CardHeader>
	<CardContent class="space-y-3">
		<span class="sr-only" role="status">{isLoading ? 'Loading sessions' : ''}</span>
		{#if loadError}
			<LoadErrorCard
				compact
				title="Couldn't load your sessions"
				message={loadError}
				onRetry={load}
				onRecovered={() => list?.focus()}
			/>
		{:else if isLoading}
			<div class="space-y-2" aria-hidden="true">
				<Skeleton class="h-16 w-full" />
				<Skeleton class="h-16 w-full" />
			</div>
		{:else}
			<ul bind:this={list} class="divide-y outline-none" aria-label="Sessions" tabindex="-1">
				{#each sessions as session (session.id)}
					{@const DeviceIcon = iconOf(session)}
					<li class="flex min-h-16 items-center justify-between gap-3 py-2">
						<div class="flex min-w-0 items-center gap-3">
							<div class="grid size-9 shrink-0 place-items-center rounded-full bg-sunk">
								<DeviceIcon class="size-5 text-muted-foreground" aria-hidden="true" />
							</div>
							<div class="min-w-0">
								<p class="flex flex-wrap items-center gap-2 text-sm font-medium">
									<span class="truncate">{deviceOf(session)}</span>
									{#if session.current}
										<Badge variant="outline">This device</Badge>
									{/if}
									{#if session.installedApp}
										<Badge variant="outline">VROOM app</Badge>
									{/if}
								</p>
								<p class="text-sm text-muted-foreground">{activity(session)}</p>
								{#if origin(session)}
									<p class="text-sm text-muted-foreground">{origin(session)}</p>
								{/if}
							</div>
						</div>
						{#if !session.current}
							<Button
								variant="outline"
								data-end-session
								aria-label="Sign out {deviceOf(session)}, {activity(session).toLowerCase()}"
								onclick={() => confirmEnd(session)}
							>
								Sign out
							</Button>
						{/if}
					</li>
				{/each}
			</ul>
			<div class="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
				<p class="text-sm text-muted-foreground">
					{others.length === 0
						? 'You are signed in only here.'
						: 'Don’t recognise one? Sign it out. This device stays signed in.'}
				</p>
				<Button
					variant="outline"
					disabled={others.length === 0}
					onclick={() => (othersConfirmOpen = true)}
				>
					Sign out everywhere else
				</Button>
			</div>
		{/if}
	</CardContent>
</Card>

<ConfirmDialog
	bind:open={endConfirmOpen}
	title="Sign out this device?"
	description={pendingEnd
		? `${deviceOf(pendingEnd)} will be signed out the next time it opens VROOM. You stay signed in here.`
		: ''}
	confirmLabel="Sign out"
	onConfirm={() => (pendingEnd ? endSession(pendingEnd) : undefined)}
	onCloseAutoFocus={focusAfterEnding}
/>

<ConfirmDialog
	bind:open={othersConfirmOpen}
	title="Sign out everywhere else?"
	description={`This signs out ${deviceCount(others.length)}. You stay signed in here.`}
	confirmLabel="Sign out others"
	onConfirm={endOthers}
	onCloseAutoFocus={focusAfterSigningOut}
/>
