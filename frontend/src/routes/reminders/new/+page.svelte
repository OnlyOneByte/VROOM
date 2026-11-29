<script lang="ts">
	import ReminderFormPage from '#lib/components/reminders/ReminderFormPage.svelte';
	import { routes } from '#lib/routes.ts';
</script>

<svelte:head>
	<title>New reminder - VROOM Car Tracker</title>
	<meta name="description" content="Add a reminder for maintenance, renewals or a recurring cost" />
</svelte:head>

<ReminderFormPage returnTo={routes.reminders} />
