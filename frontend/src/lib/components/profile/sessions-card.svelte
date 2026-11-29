<script lang="ts">
	import { onMount } from 'svelte';
	import { LoaderCircle, Monitor, Smartphone, TriangleAlert } from '@lucide/svelte';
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
	import { authApi, type SignInSession } from '#lib/services/auth-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import {
		capitalize,
		formatCompactRelativeTime,
		formatRelativeTime
	} from '#lib/utils/formatters.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		providers: { id: string; displayName: string }[];
	}

	let { providers }: Props = $props();

	let sessions = $state<SignInSession[]>([]);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let busy = $state(false);
	let pendingEnd = $state<SignInSession | null>(null);
	let endConfirmOpen = $state(false);
	let othersConfirmOpen = $state(false);

	const others = $derived(sessions.filter(s => !s.current));

	export async function load() {
		loadError = null;
		try {
			sessions = await authApi.getSessions();
		} catch (err) {
			loadError = `Couldn't load your sessions. ${userFacingErrorMessage(err)}`;
		} finally {
			isLoading = false;
		}
	}

	onMount(load);

	const at = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000));

	function deviceOf(session: SignInSession) {
		return session.device ?? 'Unknown browser';
	}

	const iconOf = (session: SignInSession) =>
		/\b(iOS|Android)\b/.test(session.device ?? '') ? Smartphone : Monitor;

	function activity(session: SignInSession) {
		if (session.current) return 'Active now';
		const seen = at(session.lastSeenAt);
		return seen ? `Last active ${formatCompactRelativeTime(seen)}` : 'Last active not recorded';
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
		return [signedIn, session.network && `Network ${session.network}`].filter(Boolean).join(' · ');
	}

	function confirmEnd(session: SignInSession) {
		pendingEnd = session;
		endConfirmOpen = true;
	}

	async function endSession(session: SignInSession) {
		busy = true;
		try {
			await authApi.endSession(session.id);
			sessions = sessions.filter(s => s.id !== session.id);
			appStore.showSuccess('Session ended');
		} catch (err) {
			appStore.showError(`Couldn't end that session. ${userFacingErrorMessage(err)}`);
		} finally {
			busy = false;
		}
	}

	async function endOthers() {
		busy = true;
		try {
			const ended = await authApi.endOtherSessions();
			sessions = sessions.filter(s => s.current);
			appStore.showSuccess(
				ended === 1 ? 'Signed out 1 other session' : `Signed out ${ended} other sessions`
			);
		} catch (err) {
			appStore.showError(`Couldn't sign out your other sessions. ${userFacingErrorMessage(err)}`);
		} finally {
			busy = false;
		}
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
			<div class="flex items-start gap-3 rounded-(--r-md) bg-due-tint p-3" role="alert">
				<TriangleAlert class="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
				<p class="flex-1 text-sm">{loadError}</p>
				<Button variant="outline" onclick={load}>Try again</Button>
			</div>
		{:else if isLoading}
			<div class="space-y-2" aria-hidden="true">
				<Skeleton class="h-16 w-full" />
				<Skeleton class="h-16 w-full" />
			</div>
		{:else}
			<ul class="divide-y" aria-label="Sessions">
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
								aria-label="End session on {deviceOf(session)}"
								disabled={busy}
								onclick={() => confirmEnd(session)}
							>
								End
							</Button>
						{/if}
					</li>
				{/each}
			</ul>
			<div class="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
				<p class="text-sm text-muted-foreground">
					{others.length === 0
						? 'You are signed in only here.'
						: 'Lost a device, or signed in somewhere you shouldn’t have?'}
				</p>
				<Button
					variant="outline"
					disabled={busy || others.length === 0}
					onclick={() => (othersConfirmOpen = true)}
				>
					{#if busy}
						<LoaderCircle class="size-4 animate-spin" />
					{/if}
					Sign out everywhere else
				</Button>
			</div>
		{/if}
	</CardContent>
</Card>

<ConfirmDialog
	bind:open={endConfirmOpen}
	title="End this session?"
	description={pendingEnd
		? `${deviceOf(pendingEnd)} will be signed out the next time it opens VROOM. You stay signed in here.`
		: ''}
	confirmLabel="End session"
	onConfirm={() => (pendingEnd ? endSession(pendingEnd) : undefined)}
/>

<ConfirmDialog
	bind:open={othersConfirmOpen}
	title="Sign out everywhere else?"
	description={`Every other browser and device will be signed out (${others.length}). You stay signed in here.`}
	confirmLabel="Sign out others"
	onConfirm={endOthers}
/>
