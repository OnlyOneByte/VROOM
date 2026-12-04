<script lang="ts">
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';
	import ModelProvidersCard from '#lib/components/settings/cards/ModelProvidersCard.svelte';
	import { routes } from '#lib/routes.ts';
</script>

<svelte:head>
	<title>AI helpers - VROOM Car Tracker</title>
	<meta
		name="description"
		content="Connect your own AI providers for receipt scanning and the assistant"
	/>
</svelte:head>

<div class="pb-14 lg:pb-38 short:pb-38">
	<SettingsPageHeader
		title="AI helpers"
		description="Optional. Use your own provider to scan receipts and answer questions about your costs."
		parent={{ route: routes.settingsConnections, label: 'Connections' }}
	/>

	<div class="grid grid-cols-1 gap-y-6">
		<ModelProvidersCard domain="vlm" />
		<ModelProvidersCard domain="llm" />
	</div>
</div>
