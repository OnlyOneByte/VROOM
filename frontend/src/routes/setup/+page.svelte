<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { LoaderCircle, Lock } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import * as RadioGroup from '#lib/components/ui/radio-group/index.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import Wordmark from '#lib/components/common/Wordmark.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { signupApi, type SignupMode, type SignupSettings } from '#lib/services/signup-api.ts';
	import { apiClient } from '#lib/services/api-client.ts';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { routes } from '#lib/routes.ts';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	const MODES: { value: SignupMode; label: string; detail: string }[] = [
		{
			value: 'invite',
			label: 'Invite only (recommended)',
			detail: 'Only people you invite can create an account.'
		},
		{
			value: 'approval',
			label: 'Approval',
			detail: 'Anyone can sign up; you approve each new account.'
		},
		{ value: 'open', label: 'Open', detail: 'Anyone with the link can sign up.' },
		{ value: 'closed', label: 'Just me', detail: 'Sign-up is closed.' }
	];

	let settings = $state<SignupSettings | null>(null);
	let mode = $state<SignupMode>('invite');
	let loadError = $state<string | null>(null);
	let saving = $state(false);

	async function load() {
		loadError = null;
		try {
			settings = await signupApi.getSettings();
			if (settings.modeLocked) mode = settings.mode;
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		}
	}

	let pending = $derived(authStore.user?.setupPending === true);

	function leave() {
		void goto(resolve(routes.dashboard), { replaceState: true });
	}

	$effect(() => {
		if (!pending) leave();
	});

	onMount(() => {
		if (pending) void load();
	});

	function markDone() {
		if (authStore.user) authStore.setUser({ ...authStore.user, setupPending: false });
	}

	async function finish(event: SubmitEvent) {
		event.preventDefault();
		if (saving) return;
		saving = true;
		try {
			await apiClient.post<SignupSettings>('/admin/setup', { mode });
			markDone();
		} catch (e) {
			if (e instanceof ApiError && e.statusCode === 409) {
				markDone();
				return;
			}
			appStore.showError(`Couldn't finish setting up. ${userFacingErrorMessage(e)}`);
		} finally {
			saving = false;
		}
	}
</script>

<svelte:head>
	<title>Set up your server - VROOM Car Tracker</title>
	<meta name="description" content="Choose who can join this VROOM server" />
</svelte:head>

<div class="min-h-screen px-4 py-6 sm:px-10">
	<Wordmark href={resolve(routes.dashboard)} />
	<div class="mx-auto mt-10 w-full max-w-[39rem] space-y-6 sm:mt-16" data-testid="first-run-setup">
		<PageHeader
			variant="display"
			eyebrow="New server"
			title="You’re the admin"
			description="You’re the first person on this server, so you manage it. You can add more admins later."
		/>

		{#if loadError}
			<LoadErrorCard title="Couldn't load the setup" message={loadError} onRetry={load} />
		{:else if !settings}
			<div class="space-y-3" data-testid="setup-loading">
				{#each MODES as option (option.value)}
					<Skeleton class="h-[4.5rem] w-full rounded-xl" />
				{/each}
			</div>
		{:else}
			<form class="space-y-6" onsubmit={finish}>
				<fieldset class="space-y-3" disabled={settings.modeLocked || saving}>
					<legend class="mb-3 text-sm font-semibold">Choose who can join</legend>
					<RadioGroup.Root bind:value={mode} class="gap-3">
						{#each MODES as option (option.value)}
							<Label
								for="setup-mode-{option.value}"
								class="flex cursor-pointer items-start gap-3 rounded-xl border p-4 font-normal has-[[data-state=checked]]:border-2 has-[[data-state=checked]]:border-foreground has-[[data-state=checked]]:p-[calc(1rem-1px)]"
							>
								<RadioGroup.Item
									value={option.value}
									id="setup-mode-{option.value}"
									disabled={settings.modeLocked}
									class="mt-0.5"
								/>
								<span>
									<span class="block font-semibold">{option.label}</span>
									<span class="block text-sm text-muted-foreground">{option.detail}</span>
								</span>
							</Label>
						{/each}
					</RadioGroup.Root>
					{#if settings.modeLocked}
						<p
							class="flex items-center gap-2 text-sm text-muted-foreground"
							data-testid="setup-mode-locked"
						>
							<Lock class="h-4 w-4 shrink-0" aria-hidden="true" />
							Set by <code class="font-mono text-xs">SIGNUP_MODE</code> on the server.
						</p>
					{/if}
				</fieldset>

				<p class="text-sm text-muted-foreground">
					Locked out later? Run
					<code class="font-mono text-xs text-foreground"
						>bun run admin:recover --email {authStore.user?.email ?? 'you@example.com'}</code
					>
					on the server.
				</p>

				<Button type="submit" size="lg" class="h-12 w-full rounded-full" disabled={saving}>
					{#if saving}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
					{/if}
					Continue to my garage
				</Button>
			</form>
		{/if}
	</div>
</div>
