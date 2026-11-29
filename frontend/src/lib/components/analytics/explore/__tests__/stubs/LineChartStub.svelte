<script lang="ts">
	import { onDestroy } from 'svelte';
	import { mounted, type ChartProps } from './chart-registry';

	let props: ChartProps = $props();
	const entry = {
		kind: 'line' as const,
		get props() {
			return props;
		}
	};
	mounted.push(entry);
	onDestroy(() => {
		const at = mounted.indexOf(entry);
		if (at >= 0) mounted.splice(at, 1);
	});
</script>
