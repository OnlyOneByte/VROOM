<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { page } from '$app/state';
	import ExpenseForm from '#lib/components/expenses/form/ExpenseForm.svelte';

	let expenseId = $derived(page.params.id);
	let returnTo = $derived(page.url.searchParams.get('returnTo') || '/expenses');
</script>

<svelte:head>
	<title>{m.expf_page_title_edit()}</title>
	<meta name="description" content={m.expf_page_description_edit()} />
</svelte:head>

<ExpenseForm {expenseId} {returnTo} />
