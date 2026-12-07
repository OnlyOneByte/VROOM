<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import { adminApi, type FeaturesChange, type ServerFeatures } from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';

	interface Props {
		features: ServerFeatures;
		canChange: boolean;
		onChange: (_features: ServerFeatures) => void;
	}

	let { features, canChange, onChange }: Props = $props();

	const saved = $derived(features.communityCollector.url ?? '');
	const sharing = $derived(features.communityCollector.enabled);
	const statsOn = $derived(features.communityStats.mode !== 'off');
	let draft = $state<string | null>(null);
	let saving = $state(false);
	let error = $state<string | null>(null);

	const address = $derived((draft ?? saved).trim());
	const edited = $derived(draft !== null && address !== saved);

	async function save(change: FeaturesChange, success: string) {
		if (saving) return;
		saving = true;
		error = null;
		try {
			const view = await adminApi.changeFeatures(change);
			draft = null;
			onChange(view.features);
			appStore.showSuccess(success);
		} catch (e) {
			error = userFacingErrorMessage(e);
		} finally {
			saving = false;
		}
	}

	function withAddress(change: FeaturesChange): FeaturesChange {
		return edited ? { ...change, communityCollectorUrl: address || null } : change;
	}

	function toggle(on: boolean) {
		void save(
			withAddress({ communityCollector: on }),
			on
				? 'Sharing with the community collector. The first upload goes out within the hour.'
				: 'Stopped sharing. This server asked the collector to delete its data.'
		);
	}

	function saveAddress() {
		void save(withAddress({}), 'Collector address saved');
	}
</script>

<div class="space-y-3 py-3" data-testid="community-collector">
	<div class="flex items-start justify-between gap-4">
		<div class="min-w-0">
			<label for="feature-community-collector" class="block text-sm font-medium">
				Share with a community collector
			</label>
			<p id="feature-community-collector-help" class="text-sm text-muted-foreground">
				Once a week, sends this server's published community figures to the collector below and
				shows its figures from other servers next to yours. Only people who chose to take part are
				counted, and nothing about any one person or car is sent.
			</p>
			{#if !statsOn}
				<p class="text-sm text-muted-foreground" data-testid="community-collector-needs-stats">
					Turn on community stats first.
				</p>
			{/if}
		</div>
		<Switch
			id="feature-community-collector"
			bind:checked={() => sharing, next => toggle(next)}
			disabled={!canChange || (!sharing && (!statsOn || address === ''))}
			aria-disabled={saving}
			aria-describedby="feature-community-collector-help"
			aria-busy={saving}
		/>
	</div>
	<div class="space-y-2">
		<label for="community-collector-url" class="block text-sm font-medium">
			Collector address
		</label>
		<Input
			id="community-collector-url"
			type="url"
			inputmode="url"
			autocapitalize="off"
			spellcheck={false}
			placeholder="https://stats.example.org"
			value={draft ?? saved}
			oninput={event => {
				draft = event.currentTarget.value;
				error = null;
			}}
			disabled={!canChange}
			aria-invalid={error !== null}
			aria-describedby={error
				? 'community-collector-url-hint community-collector-url-error'
				: 'community-collector-url-hint'}
		/>
		<p id="community-collector-url-hint" class="text-sm text-muted-foreground">
			No collector is set up by default. Use one you trust: its address starts with https://.
		</p>
		{#if error}
			<FormFieldError id="community-collector-url-error">{error}</FormFieldError>
		{/if}
	</div>
	{#if canChange && edited}
		<div class="flex flex-wrap items-center gap-2" aria-busy={saving}>
			<Button variant="outline" aria-disabled={saving} onclick={saveAddress}>Save address</Button>
		</div>
	{/if}
	{#if saving}
		<p class="text-sm" role="status" data-testid="community-collector-saving">Saving…</p>
	{/if}
</div>
