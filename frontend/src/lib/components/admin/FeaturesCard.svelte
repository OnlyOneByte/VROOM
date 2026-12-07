<script lang="ts">
	import { Switch } from '#lib/components/ui/switch/index.ts';
	import CommunityCollectorSetting from '#lib/components/admin/CommunityCollectorSetting.svelte';
	import { adminApi, type ServerFeatures } from '#lib/services/admin-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';

	interface Props {
		features: ServerFeatures;
		canChange: boolean;
		onChange: (_features: ServerFeatures) => void;
	}

	let { features, canChange, onChange }: Props = $props();

	let saving = $state<'communityStats' | 'demoGarage' | null>(null);

	async function save(
		key: 'communityStats' | 'demoGarage',
		change: { communityStats?: 'off' | 'local'; demoGarage?: boolean },
		success: string
	) {
		if (saving) return;
		saving = key;
		try {
			const view = await adminApi.changeFeatures(change);
			onChange(view.features);
			appStore.showSuccess(success);
		} catch (error) {
			handleErrorWithNotification(error, "Couldn't change the setting");
		} finally {
			saving = null;
		}
	}

	function setCommunity(on: boolean) {
		void save(
			'communityStats',
			{ communityStats: on ? 'local' : 'off' },
			on ? 'Community stats turned on' : 'Community stats turned off'
		);
	}

	function setDemo(on: boolean) {
		void save(
			'demoGarage',
			{ demoGarage: on },
			on ? 'Demo garage turned on. It is ready in a moment.' : 'Demo garage turned off'
		);
	}
</script>

{#snippet row(
	id: string,
	title: string,
	what: string,
	checked: boolean,
	locked: string | null,
	busy: boolean,
	onToggle: (_on: boolean) => void
)}
	<div class="flex items-start justify-between gap-4 py-3">
		<div class="min-w-0">
			<label for={id} class="block text-sm font-medium">{title}</label>
			<p id="{id}-help" class="text-sm text-muted-foreground">
				{what}{#if locked}<span class="block text-xs">{locked}</span>{/if}
			</p>
			{#if busy}
				<p class="text-sm" role="status" data-testid="{id}-saving">Saving…</p>
			{/if}
		</div>
		<Switch
			{id}
			bind:checked={() => checked, next => onToggle(next)}
			disabled={!canChange || locked !== null}
			aria-disabled={saving !== null}
			aria-describedby="{id}-help"
			aria-busy={busy}
		/>
	</div>
{/snippet}

<section aria-labelledby="server-features-title" class="space-y-2" data-testid="server-features">
	<h2 id="server-features-title" class="text-lg font-semibold">Features</h2>
	<div class="divide-y divide-border">
		{@render row(
			'feature-community-stats',
			'Community stats',
			'Anonymous cost comparisons. Each person still chooses whether to take part.',
			features.communityStats.mode !== 'off',
			features.communityStats.locked ? 'Set by COMMUNITY_STATS on the server.' : null,
			saving === 'communityStats',
			setCommunity
		)}
		<CommunityCollectorSetting {features} {canChange} {onChange} />
		{@render row(
			'feature-demo-garage',
			'Demo garage',
			'A read-only demo account anyone can open from the landing page.',
			features.demoGarage.enabled,
			features.demoGarage.locked ? 'Set by DEMO_MODE on the server.' : null,
			saving === 'demoGarage',
			setDemo
		)}
	</div>
	{#if !canChange}
		<p class="text-xs text-muted-foreground">
			Your role can see these settings but not change them.
		</p>
	{/if}
</section>
