<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import AdminTabs from './AdminTabs.svelte';
	import { signupApi } from '#lib/services/signup-api.ts';
	import { adminTabs, canAny } from '#lib/utils/admin-access.ts';
	import type { PackedRules } from '#lib/utils/permissions.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		title: string;
		description?: string | Snippet;
		permission: string | readonly string[];
		headerAction?: Snippet<[PackedRules]>;
		onAllowed?: (_rules: PackedRules) => void;
		children: Snippet<[PackedRules]>;
	}

	let { title, description, permission, headerAction, onAllowed, children }: Props = $props();

	let rules = $state<PackedRules | null>(null);
	let loadError = $state<string | null>(null);
	let tabs = $derived(rules ? adminTabs(rules) : []);
	let permissions = $derived(typeof permission === 'string' ? [permission] : permission);
	let allowed = $derived(rules ? canAny(rules, permissions) : false);

	async function load() {
		loadError = null;
		try {
			const loaded = await signupApi.serverRules();
			rules = loaded;
			if (canAny(loaded, permissions)) onAllowed?.(loaded);
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		}
	}

	onMount(load);
</script>

{#snippet action()}
	{#if rules && allowed && headerAction}
		{@render headerAction(rules)}
	{/if}
{/snippet}

<div class="mx-auto w-full max-w-5xl space-y-6">
	<PageHeader {title} {description} eyebrow="Admin" actions={headerAction ? action : undefined} />

	{#if tabs.length > 0}
		<AdminTabs {tabs} />
	{/if}

	{#if loadError}
		<LoadErrorCard title="Couldn't load the admin pages" message={loadError} onRetry={load} />
	{:else if !rules}
		<div class="space-y-3" data-testid="admin-loading">
			<Skeleton class="h-11 w-full rounded-lg" />
			<Skeleton class="h-64 w-full rounded-xl" />
		</div>
	{:else if !allowed}
		<p class="rounded-lg border bg-card p-6 text-sm text-muted-foreground" data-testid="not-admin">
			{tabs.length > 0
				? "Your role on this server doesn't include this page."
				: 'Only a server admin can see this page.'}
		</p>
	{:else}
		{@render children(rules)}
	{/if}
</div>
