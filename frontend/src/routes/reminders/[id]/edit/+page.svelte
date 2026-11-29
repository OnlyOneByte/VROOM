<script lang="ts">
	import { page } from '$app/state';
	import ReminderFormPage from '#lib/components/reminders/ReminderFormPage.svelte';
	import { routes } from '#lib/routes.ts';

	let reminderId = $derived(page.params.id);
</script>

<svelte:head>
	<title>Edit reminder - VROOM Car Tracker</title>
	<meta name="description" content="Change a reminder" />
</svelte:head>

{#key reminderId}
	<ReminderFormPage {reminderId} returnTo={routes.reminders} />
{/key}
