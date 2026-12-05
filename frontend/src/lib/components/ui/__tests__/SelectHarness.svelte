<script lang="ts">
	import * as Select from '../select/index.ts';

	let value = $state('a');
</script>

<Select.Root type="single" bind:value>
	<Select.Trigger aria-label="Pick one">{value}</Select.Trigger>
	<Select.Content>
		<Select.Item value="a" label="A">A</Select.Item>
		<Select.Item value="b" label="B">B</Select.Item>
	</Select.Content>
</Select.Root>
