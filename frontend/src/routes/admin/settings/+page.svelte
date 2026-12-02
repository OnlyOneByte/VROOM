<script lang="ts">
	import { tick } from 'svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import AdminShell from '#lib/components/admin/AdminShell.svelte';
	import EnvironmentPanel from '#lib/components/admin/EnvironmentPanel.svelte';
	import SignupModeCard from '#lib/components/settings/who-can-join/SignupModeCard.svelte';
	import ServerInvitesCard from '#lib/components/settings/who-can-join/ServerInvitesCard.svelte';
	import PendingAccountsCard from '#lib/components/settings/who-can-join/PendingAccountsCard.svelte';
	import { signupApi, type SignupSettings } from '#lib/services/signup-api.ts';
	import { can, type PackedRules } from '#lib/utils/permissions.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	let settings = $state<SignupSettings | null>(null);
	let loadError = $state<string | null>(null);
	let seesEnvironment = $state(false);
	let managesSignup = $state(false);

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

	function start(rules: PackedRules) {
		seesEnvironment = can(rules, 'server.settings.read');
		managesSignup = can(rules, 'server.signup.manage');
		if (managesSignup) void load();
	}
</script>

<svelte:head>
	<title>Server settings - VROOM Car Tracker</title>
	<meta name="description" content="Choose who can join this VROOM server" />
</svelte:head>

<AdminShell
	title="Server settings"
	description="These apply to everyone on this server. Changes are logged."
	permission={['server.signup.manage', 'server.settings.read']}
	onAllowed={start}
>
	<div class="grid gap-x-10 gap-y-8 lg:grid-cols-2">
		{#if managesSignup}
			{#if loadError}
				<LoadErrorCard
					title="Couldn't load the server settings"
					message={loadError}
					onRetry={load}
				/>
			{:else if !settings}
				<div class="space-y-6" data-testid="server-loading">
					<Skeleton class="h-[26rem] w-full rounded-xl" />
					<Skeleton class="h-40 w-full rounded-xl" />
				</div>
			{:else}
				<div class="min-w-0 space-y-6">
					<SignupModeCard {settings} onChange={next => (settings = next)} />
					<PendingAccountsCard approval={settings.mode === 'approval'} />
					<ServerInvitesCard closed={settings.mode === 'closed'} />
				</div>
			{/if}
		{/if}
		{#if seesEnvironment}
			<div class="min-w-0">
				<EnvironmentPanel startOpen={!managesSignup} />
			</div>
		{/if}
	</div>
</AdminShell>
