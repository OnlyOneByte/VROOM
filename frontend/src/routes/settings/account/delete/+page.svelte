<script lang="ts">
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';
	import DeleteAccountFlow from '#lib/components/profile/delete-account-flow.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import { routes } from '#lib/routes.ts';

	let demo = $derived(authStore.user?.demo === true);
</script>

<svelte:head>
	<title>Delete account - VROOM Car Tracker</title>
	<meta name="description" content="Delete your account and everything in it" />
</svelte:head>

<FormLayout>
	<SettingsPageHeader
		title="Delete account"
		description="Three steps: see what goes, settle your shared cars, then confirm."
		parent={{ route: routes.settingsAccount, label: 'Account' }}
	/>

	{#if demo}
		<p class="text-sm text-muted-foreground" data-testid="delete-account-demo">
			The demo garage can't be deleted.
		</p>
	{:else}
		<DeleteAccountFlow />
	{/if}
</FormLayout>
