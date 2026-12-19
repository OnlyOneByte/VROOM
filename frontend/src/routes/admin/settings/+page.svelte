<script lang="ts">
	import { tick } from 'svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import AdminShell from '#lib/components/admin/AdminShell.svelte';
	import EnvironmentPanel from '#lib/components/admin/EnvironmentPanel.svelte';
	import SignupModeCard from '#lib/components/settings/who-can-join/SignupModeCard.svelte';
	import ServerInvitesCard from '#lib/components/settings/who-can-join/ServerInvitesCard.svelte';
	import PendingAccountsCard from '#lib/components/settings/who-can-join/PendingAccountsCard.svelte';
	import { adminApi, type ServerSettingsView } from '#lib/services/admin-api.ts';
	import { signupApi, type SignupSettings } from '#lib/services/signup-api.ts';
	import { can, type PackedRules } from '#lib/utils/permissions.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	let settings = $state<SignupSettings | null>(null);
	let loadError = $state<string | null>(null);
	let view = $state<ServerSettingsView | null>(null);
	let viewError = $state<string | null>(null);
	let seesEnvironment = $state(false);
	let changesSettings = $state(false);
	let managesSignup = $state(false);
	let cards = $state<ReturnType<typeof loadCards> | null>(null);

	function loadCards() {
		return Promise.all([
			import('#lib/components/admin/FeaturesCard.svelte'),
			import('#lib/components/admin/PrivateNetworkCard.svelte'),
			import('#lib/components/admin/ServerAiCard.svelte')
		]);
	}

	async function load() {
		loadError = null;
		try {
			settings = await signupApi.getSettings();
		} catch (e) {
			loadError = userFacingErrorMessage(e);
			return;
		}
		await tick();
		if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
	}

	async function loadView() {
		viewError = null;
		try {
			view = await adminApi.serverSettings();
		} catch (e) {
			viewError = userFacingErrorMessage(e);
		}
	}

	function start(rules: PackedRules) {
		seesEnvironment = can(rules, 'server.settings.read');
		changesSettings = can(rules, 'server.settings.write');
		managesSignup = can(rules, 'server.signup.manage');
		if (managesSignup) void load();
		if (seesEnvironment) {
			cards = loadCards();
			void loadView();
		}
	}
</script>

<svelte:head>
	<title>Server settings - VROOM Car Tracker</title>
	<meta name="description" content="Choose who can join this VROOM server" />
</svelte:head>

{#snippet featuresLoading()}
	<div data-testid="features-loading">
		<Skeleton class="h-36 w-full rounded-xl" />
	</div>
{/snippet}

{#snippet features()}
	{#if cards}
		{#await cards}
			{@render featuresLoading()}
		{:then [{ default: FeaturesCard }, { default: PrivateNetworkCard }, { default: ServerAiCard }]}
			{#if view}
				<FeaturesCard
					features={view.features}
					canChange={changesSettings}
					onChange={next => view && (view = { ...view, features: next })}
				/>
				<PrivateNetworkCard
					list={view.privateNetwork}
					canChange={changesSettings}
					adminEmailsSet={view.environment.some(
						row => row.name === 'ADMIN_EMAILS' && row.state === 'set'
					)}
					onChange={next => view && (view = { ...view, privateNetwork: next })}
				/>
				{#if view.ai}
					<ServerAiCard
						ai={view.ai}
						canChange={changesSettings}
						onChange={next => view && (view = { ...view, ai: next })}
					/>
				{/if}
			{:else if !viewError}
				{@render featuresLoading()}
			{/if}
		{:catch}
			<LoadErrorCard
				title="Couldn't load these settings"
				message="Part of the page didn't download. Check your connection, then reload."
				onRetry={() => location.reload()}
			/>
		{/await}
	{/if}
{/snippet}

<AdminShell
	description="These apply to everyone on this server. Changes are logged."
	permission={['server.signup.manage', 'server.settings.read']}
	onAllowed={start}
>
	<div class="grid gap-x-10 gap-y-8 lg:grid-cols-2">
		<div class="min-w-0 space-y-6">
			{#if managesSignup}
				{#if loadError}
					<LoadErrorCard
						title="Couldn't load the server settings"
						message={loadError}
						onRetry={load}
					/>
				{:else if !settings}
					<div data-testid="server-loading">
						<Skeleton class="h-[26rem] w-full rounded-xl" />
					</div>
				{:else}
					<SignupModeCard {settings} onChange={next => (settings = next)} />
				{/if}
			{/if}
			{@render features()}
			{#if managesSignup && settings}
				<PendingAccountsCard approval={settings.mode === 'approval'} />
				<ServerInvitesCard closed={settings.mode === 'closed'} />
			{:else if managesSignup && !loadError}
				<Skeleton class="h-40 w-full rounded-xl" />
			{/if}
		</div>
		{#if seesEnvironment}
			<div class="min-w-0">
				<EnvironmentPanel
					rows={view?.environment ?? null}
					loadError={viewError}
					onRetry={loadView}
					startOpen={!managesSignup}
				/>
			</div>
		{/if}
	</div>
</AdminShell>
