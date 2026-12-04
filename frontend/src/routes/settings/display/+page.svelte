<script lang="ts">
	import SettingsPageHeader from '#lib/components/settings/SettingsPageHeader.svelte';
	import LookAndUnitsSection from '#lib/components/settings/sections/LookAndUnitsSection.svelte';
</script>

<svelte:head>
	<title>Look and units - VROOM Car Tracker</title>
	<meta name="description" content="Light or dark, your accent, units and currency" />
</svelte:head>

<SettingsPageHeader
	title="Look and units"
	description="Light or dark, your accent, units and currency. Changes save right away."
/>

<LookAndUnitsSection />
