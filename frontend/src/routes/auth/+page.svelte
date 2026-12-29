<script lang="ts">
	import { onMount } from 'svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import Wordmark from '#lib/components/common/Wordmark.svelte';
	import { focusFirstButton } from '#lib/utils/focus.ts';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { SIGN_OUT_UNFINISHED_MESSAGE } from '#lib/utils/sign-out-message.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { authApi, type PublicSignupInfo } from '#lib/services/auth-api.ts';
	import { routes } from '#lib/routes.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { LoaderCircle, TriangleAlert } from '@lucide/svelte';
	import { formatDateWith } from '#lib/utils/formatters.ts';
	import { authProviderIcon } from '#lib/constants/auth-providers.ts';
	import { m } from '#lib/paraglide/messages.js';

	const authErrorMessages: Record<string, { title: () => string; body: () => string }> = {
		invalid_state: {
			title: m.auth_error_invalid_state_title,
			body: m.auth_error_invalid_state_body
		},
		email_exists: { title: m.auth_error_email_exists_title, body: m.auth_error_email_exists_body },
		provider_unavailable: {
			title: m.auth_error_provider_unavailable_title,
			body: m.auth_error_provider_unavailable_body
		},
		no_email: { title: m.auth_error_no_email_title, body: m.auth_error_no_email_body },
		unknown_provider: {
			title: m.auth_error_unknown_provider_title,
			body: m.auth_error_unknown_provider_body
		},
		provider_error: {
			title: m.auth_error_provider_error_title,
			body: m.auth_error_provider_error_body
		},
		cancelled: { title: m.auth_error_cancelled_title, body: m.auth_error_cancelled_body },
		account_disabled: {
			title: m.auth_error_account_disabled_title,
			body: m.auth_error_account_disabled_body
		},
		signup_closed: {
			title: m.auth_error_signup_closed_title,
			body: m.auth_error_signup_closed_body
		},
		signup_invite_required: {
			title: m.auth_error_signup_invite_required_title,
			body: m.auth_error_signup_invite_required_body
		},
		signup_domain_not_allowed: {
			title: m.auth_error_signup_domain_not_allowed_title,
			body: m.auth_error_signup_domain_not_allowed_body
		}
	};

	let providers = $state<{ id: string; displayName: string }[]>([]);
	let isLoadingProviders = $state(true);
	let fetchError = $state<string | null>(null);
	let signingInProvider = $state<string | null>(null);
	let optionsCard = $state<HTMLElement | null>(null);
	let signupInfo = $state<PublicSignupInfo | null>(null);

	const authError = $derived(page.url.searchParams.get('auth_error'));
	const deletionDeadline = $derived.by(() => {
		const dueAt = Number(page.url.searchParams.get('deletion_due'));
		if (!Number.isInteger(dueAt) || dueAt <= 0) return null;
		return formatDateWith(new Date(dueAt * 1000), { dateStyle: 'long', timeStyle: 'short' });
	});
	const refusedNewAccount = $derived(authError?.startsWith('signup_') ?? false);
	const takesNewAccounts = $derived(signupInfo?.mode !== 'closed' && authError !== 'signup_closed');
	const isFirstVisit = $derived(
		(page.url.searchParams.has('start') || refusedNewAccount) && takesNewAccounts
	);

	const newHereLine = $derived.by(() => {
		if (!signupInfo) return null;
		const allowedEmail = signupInfo.domainRestricted ? m.auth_with_allowed_email() : '';
		const newHere = isFirstVisit ? '' : m.auth_new_here();
		switch (signupInfo.mode) {
			case 'open':
				return m.auth_signup_open({ newHere, allowedEmail });
			case 'approval':
				return m.auth_signup_approval({ newHere, allowedEmail });
			case 'invite':
				return m.auth_signup_invite({ newHere });
			case 'closed':
				return m.auth_signup_closed();
		}
	});

	const authErrorMessage = $derived(authError ? (authErrorMessages[authError] ?? null) : null);
	const showNewHereLine = $derived(
		newHereLine !== null &&
			!(refusedNewAccount && authErrorMessage) &&
			!isLoadingProviders &&
			!fetchError &&
			providers.length > 0
	);

	const authState = authStore;

	$effect(() => {
		if (!authState.isLoading && authState.isAuthenticated) {
			goto(resolve(routes.dashboard));
		}
	});

	async function loadProviders() {
		isLoadingProviders = true;
		fetchError = null;
		try {
			providers = await authApi.getProviders();
		} catch (err) {
			fetchError = userFacingErrorMessage(err);
		} finally {
			isLoadingProviders = false;
		}
	}

	async function loadSignupInfo() {
		try {
			signupInfo = await authApi.getSignupInfo();
		} catch {
			signupInfo = null;
		}
	}

	onMount(() => {
		loadProviders();
		loadSignupInfo();
	});

	let signInError = $state<string | null>(null);

	async function handleLogin(providerId: string) {
		signingInProvider = providerId;
		signInError = null;
		if (await authStore.loginWith(providerId)) return;
		signingInProvider = null;
		signInError = SIGN_OUT_UNFINISHED_MESSAGE;
	}
</script>

<svelte:head>
	<title>{m.auth_page_title()}</title>
	<meta name="description" content={m.auth_page_description()} />
</svelte:head>

<div class="min-h-screen bg-background px-[18px] pt-4 pb-10 lg:px-10">
	<Wordmark href={resolve(routes.home)} class="inline-block" />

	<div class="mx-auto mt-[8vh] grid w-full max-w-[420px] gap-3">
		{#if deletionDeadline}
			<div
				class="mb-4 rounded-[var(--r-lg)] bg-muted px-5 py-[18px]"
				role="status"
				data-testid="auth-deletion-scheduled"
			>
				<p class="font-[650]">{m.auth_deletion_scheduled_title()}</p>
				<p class="text-sm">{m.auth_deletion_scheduled_body({ deadline: deletionDeadline })}</p>
			</div>
		{/if}
		{#if authErrorMessage}
			<div
				class="mb-4 grid grid-cols-[28px_1fr] items-center gap-3.5 rounded-[var(--r-lg)] bg-due-tint px-5 py-[18px]"
				role="alert"
			>
				<TriangleAlert class="size-6 text-destructive" aria-hidden="true" />
				<div class="min-w-0">
					<p class="font-[650]">{authErrorMessage.title()}</p>
					<p class="text-sm">{authErrorMessage.body()}</p>
				</div>
			</div>
		{/if}

		<p class="text-[13px] font-medium text-muted-foreground">
			{isFirstVisit ? m.auth_eyebrow_start() : m.auth_eyebrow_sign_in()}
		</p>
		<h1
			class="font-(family-name:--font-fig) text-5xl leading-[0.9] font-bold uppercase sm:text-[64px]"
		>
			{isFirstVisit ? m.auth_heading_start() : m.auth_heading_back()}
		</h1>
		<p class="text-muted-foreground">
			{isFirstVisit ? m.auth_intro_start() : m.auth_intro_back()}
		</p>

		<div bind:this={optionsCard} class="mt-3 grid gap-3">
			{#if isLoadingProviders}
				<Skeleton class="h-13 w-full rounded-full" />
				<Skeleton class="h-13 w-full rounded-full" />
			{:else if fetchError}
				<LoadErrorCard
					compact
					title={m.auth_options_failed()}
					message={fetchError}
					onRetry={loadProviders}
					onRecovered={() => focusFirstButton(optionsCard)}
				/>
			{:else if providers.length === 0}
				<p class="text-sm text-muted-foreground" role="status">
					{m.auth_no_providers()}
				</p>
			{:else}
				{#each providers as provider (provider.id)}
					{@const IconComponent = authProviderIcon(provider.id)}
					<Button
						variant="outline"
						class="h-13 w-full text-base"
						disabled={signingInProvider !== null}
						onclick={() => handleLogin(provider.id)}
					>
						{#if signingInProvider === provider.id}
							<LoaderCircle class="size-5 motion-safe:animate-spin" aria-hidden="true" />
							{m.auth_signing_in()}
						{:else}
							<IconComponent class="size-5" />
							{m.auth_continue_with({ provider: provider.displayName })}
						{/if}
					</Button>
				{/each}
			{/if}
			{#if signInError}
				<p class="text-sm text-destructive" role="alert">{signInError}</p>
			{/if}
		</div>

		{#if showNewHereLine}
			<p class="mt-2 text-[13px] text-muted-foreground" data-testid="signup-mode-line">
				{newHereLine}
			</p>
		{/if}
	</div>
</div>
