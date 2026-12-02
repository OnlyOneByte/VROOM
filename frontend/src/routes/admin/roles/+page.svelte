<script lang="ts">
	import AdminShell from '#lib/components/admin/AdminShell.svelte';
	import ServerRolesCard from '#lib/components/settings/roles/ServerRolesCard.svelte';
</script>

<svelte:head>
	<title>Roles - VROOM Car Tracker</title>
	<meta name="description" content="Server roles and what each one can do" />
</svelte:head>

<AdminShell
	title="Roles"
	description="What each role on this server can do. Changes are logged."
	permission="server.roles.manage"
>
	{#snippet children(rules)}
		<div class="max-w-2xl">
			<ServerRolesCard {rules} />
		</div>
	{/snippet}
</AdminShell>
