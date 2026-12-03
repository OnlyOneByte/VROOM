<script lang="ts">
	import { Select as SelectPrimitive } from 'bits-ui';
	import { closeWhenLoadFails } from '../lazy-module.svelte.ts';
	import { selectPopup } from './select-content.svelte';

	let {
		open = $bindable(false),
		value = $bindable(),
		...restProps
	}: SelectPrimitive.RootProps = $props();

	closeWhenLoadFails(
		selectPopup,
		() => open,
		() => (open = false)
	);
</script>

<SelectPrimitive.Root bind:open bind:value={value as never} {...restProps} />
