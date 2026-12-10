<script lang="ts">
	import { tick } from 'svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { adminApi, type PrivateNetworkList } from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';

	interface Props {
		list: PrivateNetworkList;
		canChange: boolean;
		adminEmailsSet?: boolean;
		onChange: (_list: PrivateNetworkList) => void;
	}

	let { list, canChange, adminEmailsSet = true, onChange }: Props = $props();

	const EXAMPLE = ['192.168.1.20:9000', 'nas.home.lan', '10.0.5.0/24'].join('\n');

	const saved = $derived((list.entries ?? []).join('\n'));
	let draft = $state<string | null>(null);
	let saving = $state(false);
	let field = $state<HTMLTextAreaElement | null>(null);

	const text = $derived(draft ?? saved);
	const entries = $derived(
		text
			.split(/[\n,]/)
			.map(entry => entry.trim())
			.filter(Boolean)
	);
	const unchanged = $derived(list.narrowed && entries.join('\n') === saved);

	async function save(next: string[] | null, success: string) {
		if (saving) return;
		saving = true;
		try {
			const view = await adminApi.changePrivateNetwork(next);
			draft = null;
			onChange(view.privateNetwork);
			appStore.showSuccess(success);
			await tick();
			field?.focus();
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't change the private network list");
		} finally {
			saving = false;
		}
	}
</script>

<section aria-labelledby="private-network-title" class="space-y-3" data-testid="private-network">
	<h2 id="private-network-title" class="text-lg font-semibold">Private network</h2>
	<p id="private-network-help" class="text-sm text-muted-foreground">
		Choose which private addresses providers may reach. This can only narrow what the server's
		environment allows, and cloud metadata addresses are always refused.
	</p>
	{#snippet blockedNote()}
		{#if list.narrowed && !adminEmailsSet}
			<p class="text-sm text-muted-foreground" data-testid="private-network-blocked">
				While this server has more than one account and no ADMIN_EMAILS, providers can't reach any
				private address, so the list takes effect only once ADMIN_EMAILS is set.
			</p>
		{/if}
	{/snippet}
	{#if list.locked}
		<p class="text-sm text-muted-foreground">
			Set by {list.lockedBy ?? 'PRIVATE_PROVIDER_ENDPOINTS'} on the server.
		</p>
	{:else if !canChange}
		<p class="text-sm">
			{list.narrowed ? 'Limited to a saved list.' : 'Follows the environment.'}
		</p>
		{@render blockedNote()}
		<p class="text-sm text-muted-foreground">Your role can see this setting but not change it.</p>
	{:else}
		<p class="text-sm">
			{list.narrowed ? 'Limited to the list below.' : 'Follows the environment.'}
		</p>
		{@render blockedNote()}
		<div class="space-y-2">
			<label for="private-network-entries" class="block text-sm font-medium">
				Allowed addresses
			</label>
			<Textarea
				bind:ref={field}
				id="private-network-entries"
				rows={4}
				value={text}
				oninput={event => (draft = event.currentTarget.value)}
				placeholder={EXAMPLE}
				aria-describedby="private-network-help private-network-format"
				spellcheck={false}
				autocapitalize="off"
			/>
			<p id="private-network-format" class="text-sm text-muted-foreground">
				One per line: a host, an IP address or a range, each with an optional :port.
			</p>
		</div>
		<div class="flex flex-wrap items-center gap-2" aria-busy={saving}>
			<Button
				disabled={entries.length === 0 || unchanged}
				aria-disabled={saving}
				onclick={() => save(entries, 'Private network list saved')}
			>
				Save list
			</Button>
			{#if list.narrowed}
				<Button
					variant="outline"
					aria-disabled={saving}
					onclick={() => save(null, 'Private network follows the environment')}
				>
					Follow the environment
				</Button>
			{/if}
			{#if saving}
				<p class="text-sm" role="status">Saving…</p>
			{/if}
		</div>
	{/if}
</section>
