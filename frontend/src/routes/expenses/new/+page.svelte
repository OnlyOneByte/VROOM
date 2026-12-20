<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { page } from '$app/state';
	import ExpenseForm from '#lib/components/expenses/form/ExpenseForm.svelte';

	let returnTo = $derived(page.url.searchParams.get('returnTo') || '/expenses');
	let preselectedVehicleId = $derived(page.url.searchParams.get('vehicleId'));
	let preselectedCategory = $derived(page.url.searchParams.get('category'));
	let preselectedFinancingId = $derived(page.url.searchParams.get('financingId'));
	let preselectedAmount = $derived(page.url.searchParams.get('amount'));
	let preselectedDescription = $derived(page.url.searchParams.get('description'));
	let preselectedTags = $derived(page.url.searchParams.get('tags'));
	let queuedExpenseId = $derived(page.url.searchParams.get('queued'));
</script>

<svelte:head>
	<title>{m.expf_page_title_new()}</title>
	<meta name="description" content={m.expf_page_description_new()} />
</svelte:head>

<ExpenseForm
	{returnTo}
	{preselectedVehicleId}
	{preselectedCategory}
	{preselectedFinancingId}
	{preselectedAmount}
	{preselectedDescription}
	{preselectedTags}
	{queuedExpenseId}
/>
