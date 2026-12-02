<script lang="ts">
	import { onMount } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { ChevronRight, KeyRound } from '@lucide/svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { adminApi, type EnvState } from '#lib/services/admin-api.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	const LABELS: Record<string, string> = {
		PROVIDER_ENCRYPTION_KEY: 'Encryption key for provider secrets',
		ADMIN_EMAILS: 'Admin email addresses',
		SIGNUP_MODE: 'Sign-up mode, locked',
		SIGNUP_ALLOWED_DOMAINS: 'Allowed email domains, locked',
		FRONTEND_URL: 'Public address',
		TRUSTED_PROXY_IPS: 'Trusted proxies',
		DISABLE_RATE_LIMIT: 'Rate limiting switched off, for testing',
		DEMO_MODE: 'Demo garage',
		COMMUNITY_STATS: 'Community stats',
		PRIVATE_PROVIDER_ENDPOINTS: 'Private network addresses allowed',
		BLOCK_PRIVATE_PROVIDER_ENDPOINTS: 'Private network addresses blocked',
		VAPID_PUBLIC_KEY: 'Push notifications',
		LOCAL_OCR: 'Receipt text reading on this server'
	};

	const STATE_WORDS: Record<EnvState, string> = {
		set: 'Set',
		not_set: 'Not set',
		on: 'On',
		off: 'Off'
	};

	const wide = new MediaQuery('min-width: 64rem');
	let rows = $state<{ name: string; state: EnvState }[] | null>(null);
	let loadError = $state<string | null>(null);

	async function load() {
		loadError = null;
		try {
			rows = await adminApi.environment();
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		}
	}

	onMount(load);
</script>

<section aria-labelledby="server-environment-title">
	<details class="group space-y-2" open={wide.current}>
		<summary
			class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 lg:cursor-default"
		>
			<span class="flex items-center gap-2">
				<ChevronRight
					class="h-4 w-4 text-muted-foreground transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none lg:hidden"
					aria-hidden="true"
				/>
				<h2 id="server-environment-title" class="text-sm font-semibold">
					Set by the server's environment
				</h2>
			</span>
			<span class="inline-flex items-center gap-1 text-xs text-muted-foreground">
				<KeyRound class="h-3.5 w-3.5" aria-hidden="true" />
				Read-only here
			</span>
		</summary>
		{@render body()}
	</details>
</section>

{#snippet body()}
	{#if loadError}
		<LoadErrorCard
			compact
			title="Couldn't load the environment settings"
			message={loadError}
			onRetry={load}
		/>
	{:else if !rows}
		<Skeleton class="h-72 w-full rounded-xl" data-testid="environment-loading" />
	{:else}
		<dl class="divide-y divide-border text-sm" data-testid="environment-list">
			{#each rows as row (row.name)}
				<div class="flex items-start justify-between gap-4 py-3">
					<dt class="min-w-0">
						<span class="block font-medium">{LABELS[row.name] ?? row.name}</span>
						<code class="text-xs break-all text-muted-foreground">{row.name}</code>
					</dt>
					<dd class="shrink-0 text-muted-foreground">{STATE_WORDS[row.state]}</dd>
				</div>
			{/each}
		</dl>
		<p class="text-xs text-muted-foreground">
			Secrets and anything that could lock everyone out stay in the environment and are never shown
			on this page. Change them on the host, then restart the server.
		</p>
	{/if}
{/snippet}
