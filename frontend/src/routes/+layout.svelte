<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { onMount, type Component } from 'svelte';
	import { page, updated } from '$app/state';
	import { afterNavigate, beforeNavigate } from '$app/navigation';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { handleRouteProtection, isPublicRoute } from '#lib/utils/auth.js';
	import Navigation from '#lib/components/layout/Navigation.svelte';
	import { isFormRoute, routes } from '#lib/routes.ts';
	import { cn } from '#lib/utils.ts';
	import { toast } from 'svelte-sonner';
	import OfflineIndicator from '#lib/components/sync/OfflineIndicator.svelte';
	import { initializePWA } from '#lib/utils/pwa.ts';
	import type { InviteKind } from '#lib/utils/pwa-invite.ts';
	import { NOTIFICATION_LIMITS } from '#lib/constants/limits.ts';
	import { syncConflicts } from '#lib/utils/sync/sync-state.svelte.ts';
	import { promptNewVersion } from '#lib/utils/sync/sync-loader.ts';
	import { pwaInfo } from 'virtual:pwa-info';
	import '../app.css';
	// Theme overrides must load after app.css, or non-default themes flash the default palette.
	import '#lib/theme/themes.css';
	import '#lib/theme/fonts.css';

	import { LoaderCircle } from '@lucide/svelte';

	import { onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { themeStore } from '#lib/stores/theme.svelte.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import BrandMark from '#lib/components/common/BrandMark.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { resolve } from '$app/paths';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { watchTripPresence } from '#lib/active-trip/presence.ts';

	let { children } = $props();

	let backTarget: { x: number; y: number } | null = null;
	let stopScrollChase: (() => void) | undefined;
	let navigations = 0;
	beforeNavigate(navigation => {
		navigations++;
		stopScrollChase?.();
		backTarget = navigation.type === 'popstate' ? (navigation.to?.scroll ?? null) : null;
	});
	afterNavigate(navigation => {
		const current = ++navigations;
		stopScrollChase?.();
		const target = backTarget;
		backTarget = null;
		if (navigation.type !== 'popstate' || !target || target.y <= window.scrollY + 1) return;
		const startY = window.scrollY;
		void import('#lib/utils/scroll-restore.ts').then(
			({ chaseScroll }) => {
				if (current !== navigations || window.scrollY > startY + 1) return;
				stopScrollChase = chaseScroll(target);
			},
			() => {}
		);
	});

	let signingOutWaiting = $state(false);

	async function signOutWaiting() {
		signingOutWaiting = true;
		try {
			await authStore.logout();
			location.assign(resolve(routes.auth));
		} catch (e) {
			appStore.showError(`${m.sign_out_failed()}. ${userFacingErrorMessage(e)}`);
			signingOutWaiting = false;
		}
	}

	let settingsLoadedFor = $state<string | null>(null);
	let recurringTriggeredFor = $state<string | null>(null);

	async function loadUserSettings() {
		const userId = authState.user?.id ?? null;
		if (!userId || settingsLoadedFor === userId) return;
		try {
			await settingsStore.load();
			if (authState.user?.id === userId) settingsLoadedFor = userId;
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to load settings:', error);
		}
	}

	async function maybeTriggerRecurring() {
		const userId = authState.user?.id;
		if (!userId || recurringTriggeredFor === userId) return;
		recurringTriggeredFor = userId;
		const modules = await Promise.all([
			import('#lib/utils/reminder-helpers.ts'),
			import('#lib/services/reminder-api.ts')
		]).catch(error => {
			logLoadFailure(error, "Couldn't load the recurring-expense check");
			return null;
		});
		if (!modules) return;
		const [{ maybeTriggerRecurringExpenses }, { reminderApi }] = modules;
		await maybeTriggerRecurringExpenses({
			isAuthed: authState.isAuthenticated,
			isOnline: onlineStatus.current,
			isBrowser: true,
			userId,
			trigger: () => reminderApi.trigger()
		});
	}

	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- intentionally non-reactive tracking Set, not used in $state or $derived
	const shownNotifications = new Set<string>();

	let SyncConflictResolver = $state<Component | null>(null);
	let ActiveTripHost =
		$state<(typeof import('#lib/active-trip/ActiveTripHost.svelte'))['default']>();
	let tripBannerShown = $state(false);
	let Toaster = $state<(typeof import('#lib/components/ui/sonner/index.ts'))['Toaster']>();

	let webManifestLink = $derived(pwaInfo ? pwaInfo.webManifest.linkTag : '');

	onMount(() => {
		const timeZoneTimer = setTimeout(() => {
			import('#lib/utils/scroll-restore.ts').catch(() => {});
			import('#lib/services/analytics-api.ts').then(
				module => module.userTimeZone(),
				() => {}
			);
		});
		return () => clearTimeout(timeZoneTimer);
	});

	let PwaInvite =
		$state<(typeof import('#lib/components/layout/PWAInstallPrompt.svelte'))['default']>();
	let inviteKind = $state<InviteKind | null>(null);
	let inviteClosed = $state(false);
	let installEvents = $state(0);
	let inviteRecheck = $state(0);

	onMount(() => {
		initializePWA();
		const onInstallable = () => installEvents++;
		window.addEventListener('beforeinstallprompt', onInstallable);
		return () => window.removeEventListener('beforeinstallprompt', onInstallable);
	});

	onMount(() => {
		import('#lib/components/ui/sonner/index.ts').then(
			module => (Toaster = module.Toaster),
			error => {
				if (import.meta.env.DEV) console.error('Failed to load the toaster:', error);
			}
		);
	});

	onMount(async () => {
		themeStore.initialize();
		mayBeSignedIn = authStore.remembersUser();
		authStore.initialize({ fromCache: !isPublicRoute(page.url.pathname) });

		if (pwaInfo) {
			const pwaRegister: typeof import('virtual:pwa-register') =
				await import('virtual:pwa-register');
			pwaRegister.registerSW({
				immediate: true,
				onNeedReload() {
					void updated.check();
				},
				onRegistered(r: ServiceWorkerRegistration | undefined) {
					if (import.meta.env.DEV) console.log('SW Registered:', r);
				},
				onRegisterError(error: unknown) {
					if (import.meta.env.DEV) console.error('SW registration error', error);
				}
			});
		}
	});

	const authState = authStore;
	let appState = $derived({
		notifications: appStore.notifications
	});
	let currentPath = $derived(page.url.pathname);
	let isPending = $derived(authState.isAuthenticated && authState.user?.pendingApproval === true);
	let showNavigation = $derived(authState.isAuthenticated && !authState.isLoading && !isPending);
	let mainEl = $state<HTMLElement | null>(null);

	function skipToContent(event: MouseEvent) {
		event.preventDefault();
		mainEl?.focus();
	}
	let isAuthPage = $derived(currentPath.startsWith('/auth'));
	let isSetupPage = $derived(currentPath === routes.setup);
	let isHomePage = $derived(currentPath === '/');
	let inAppShell = $derived(showNavigation && !isAuthPage && !isSetupPage && !isHomePage);
	let mayBeSignedIn = $state(true);
	let showSplash = $derived(
		authState.isLoading &&
			(!isPublicRoute(currentPath) || ((isAuthPage || isHomePage) && mayBeSignedIn))
	);

	$effect(() => {
		if (authState.isAuthenticated && !authState.isLoading && !isPending) {
			loadUserSettings();
			maybeTriggerRecurring();
		}
	});

	$effect(() => {
		if (updated.current) promptNewVersion();
	});

	$effect(() => {
		void installEvents;
		void inviteRecheck;
		if (!inAppShell || isFormRoute(currentPath) || authState.user?.demo) return;
		if (inviteKind || inviteClosed) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		import('#lib/utils/pwa-invite.ts')
			.then(async invite => {
				invite.recordVisit();
				const kind = invite.dueInvite();
				const wait = invite.settlingFor();
				if (!kind && wait > 0) timer = setTimeout(() => inviteRecheck++, wait);
				if (!kind) return;
				const module = await import('#lib/components/layout/PWAInstallPrompt.svelte');
				if (inviteClosed || inviteKind) return;
				invite.recordInviteShown();
				PwaInvite = module.default;
				inviteKind = kind;
			})
			.catch(error => logLoadFailure(error, "Couldn't load the install invite"));
		return () => clearTimeout(timer);
	});

	let tripAccount = $derived(
		showNavigation && authState.user && !authState.user.demo ? authState.user.id : null
	);

	$effect(() => {
		if (ActiveTripHost || !tripAccount) return;
		return watchTripPresence(tripAccount, () =>
			import('#lib/active-trip/host.ts')
				.then(module => module.loadHost())
				.then(
					module => (ActiveTripHost = module.default),
					error => logLoadFailure(error, "Couldn't load the trip in progress")
				)
		);
	});

	$effect(() => {
		if (SyncConflictResolver || syncConflicts.current.length === 0) return;
		void import('#lib/components/sync/SyncConflictResolver.svelte').then(module => {
			SyncConflictResolver = module.default;
		});
	});

	$effect(() => {
		const dismissals = appStore.toastDismissals;
		if (dismissals.length === 0) return;
		for (const id of dismissals) toast.dismiss(id);
		appStore.clearToastDismissals();
	});

	$effect(() => {
		appState.notifications.forEach(notification => {
			if (shownNotifications.has(notification.id)) {
				return;
			}

			shownNotifications.add(notification.id);

			if (shownNotifications.size > NOTIFICATION_LIMITS.MAX_HISTORY) {
				const oldestId = Array.from(shownNotifications)[0];
				if (oldestId) {
					shownNotifications.delete(oldestId);
				}
			}

			const options = {
				duration: notification.duration || 5000,
				style: `--toast-duration: ${notification.duration || 5000}ms;`,
				...(notification.toastId && {
					id: notification.toastId,
					description: undefined,
					action: undefined
				}),
				...(notification.description && { description: notification.description }),
				...(notification.action && { action: notification.action }),
				...(notification.secondaryAction && { cancel: notification.secondaryAction })
			};

			const toastFn = {
				success: toast.success,
				error: toast.error,
				warning: toast.warning,
				info: toast.info
			}[notification.type];

			toastFn(notification.message, options);
			appStore.removeNotification(notification.id);
		});
	});

	$effect(() => {
		handleRouteProtection(currentPath, authState.isAuthenticated, authState.isLoading);
	});
</script>

<svelte:head>
	<!-- Viewport and theme-color belong in app.html: a copy here lands later and overrides it. -->
	<!-- eslint-disable-next-line svelte/no-at-html-tags -- PWA manifest link from @vite-pwa/sveltekit -->
	{@html webManifestLink}
</svelte:head>

{#key authState.accountKey}
	{#if showSplash}
		<div class="min-h-screen bg-background flex items-center justify-center">
			<div class="text-center">
				<BrandMark class="h-14 w-14 mx-auto mb-4" />
				<LoaderCircle class="h-8 w-8 animate-spin text-primary mx-auto mb-4" />
				<p class="text-muted-foreground">{m.layout_loading()}</p>
			</div>
		</div>
	{:else if isPending && !isPublicRoute(currentPath)}
		<main class="min-h-screen bg-background">
			{#await import('#lib/components/layout/AccountPending.svelte')}
				<div class="flex min-h-screen items-center justify-center" aria-busy="true" role="status">
					<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" aria-hidden="true" />
					<span class="sr-only">{m.common_loading()}</span>
				</div>
			{:then { default: AccountPending }}
				<AccountPending />
			{:catch}
				<div class="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-3 p-4">
					<LoadErrorCard
						title={m.layout_page_failed()}
						message={m.layout_pending_failed_body()}
						onRetry={() => location.reload()}
					/>
					<Button
						variant="ghost"
						class="h-10 self-center"
						disabled={signingOutWaiting}
						onclick={() => void signOutWaiting()}
					>
						{#if signingOutWaiting}
							<LoaderCircle class="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
						{/if}
						{m.sign_out()}
					</Button>
				</div>
			{/await}
		</main>
	{:else if isAuthPage || isHomePage || isSetupPage}
		<main class="min-h-screen bg-background">
			{@render children?.()}
		</main>
	{:else if showNavigation}
		<div class="min-h-screen bg-background">
			<a
				href="#main"
				onclick={skipToContent}
				class="sr-only rounded-md border bg-background text-sm font-medium text-foreground shadow-md outline-none focus-visible:not-sr-only focus-visible:px-4 focus-visible:py-2 focus-visible:fixed focus-visible:left-4 focus-visible:top-4 focus-visible:z-[100] focus-visible:ring-[3px] focus-visible:ring-ring"
			>
				{m.layout_skip()}
			</a>
			<Navigation />
			{#if authStore.user?.demo}
				{#await import('#lib/components/layout/DemoBanner.svelte') then { default: DemoBanner }}
					<DemoBanner />
				{:catch}{/await}
			{/if}

			<main
				bind:this={mainEl}
				id="main"
				tabindex="-1"
				class={cn(
					'outline-none',
					!isFormRoute(currentPath) &&
						'pb-[calc(6rem+env(safe-area-inset-bottom))] lg:pb-0 short:pb-0',
					tripBannerShown && 'max-lg:pb-[calc(12rem+env(safe-area-inset-bottom))] short:pb-0'
				)}
			>
				<div class="px-4 sm:px-6 lg:px-10 py-6">
					{#if ActiveTripHost && authState.user && !authState.user.demo}
						<div class="mx-auto max-w-5xl">
							<ActiveTripHost
								owner={authState.user.id}
								formRoute={isFormRoute(currentPath)}
								onShown={shown => (tripBannerShown = shown)}
							/>
						</div>
					{/if}
					{@render children?.()}
				</div>
			</main>
		</div>
	{:else}
		<main class="min-h-screen bg-background">
			{@render children?.()}
		</main>
	{/if}
{/key}

{#if !showNavigation}
	<OfflineIndicator />
{/if}

{#if PwaInvite && inviteKind && inAppShell && !isFormRoute(currentPath)}
	<PwaInvite
		kind={inviteKind}
		onclose={() => {
			inviteKind = null;
			inviteClosed = true;
		}}
	/>
{/if}

{#if SyncConflictResolver}
	{#key authState.accountKey}
		<SyncConflictResolver />
	{/key}
{/if}

{#if Toaster}
	<Toaster position="bottom-right" richColors closeButton />
{/if}
