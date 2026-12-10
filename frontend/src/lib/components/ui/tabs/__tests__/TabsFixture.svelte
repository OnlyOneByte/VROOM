<script lang="ts">
	import * as Tabs from '../index.ts';

	let {
		value = 'one',
		sticky = false,
		onValueChange
	}: { value?: string; sticky?: boolean; onValueChange?: (_value: string) => void } = $props();
</script>

<Tabs.Root bind:value {onValueChange}>
	<Tabs.List aria-label="Sections" {sticky}>
		<Tabs.Trigger value="one">One</Tabs.Trigger>
		<Tabs.Trigger value="two" disabled>Two</Tabs.Trigger>
		<Tabs.Trigger value="three" id="custom-three">Three</Tabs.Trigger>
	</Tabs.List>
	<Tabs.Content value="one">First panel</Tabs.Content>
	<Tabs.Content value="two">Second panel</Tabs.Content>
	<Tabs.Content value="three">Third panel</Tabs.Content>
</Tabs.Root>
<p data-testid="current">{value}</p>
