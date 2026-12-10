<script lang="ts">
	import { real, SIZE } from './real-layerchart';

	let { context = $bindable(), ...rest }: Record<string, unknown> = $props();
	const BarChart = real.BarChart!;
</script>

<BarChart {...rest} bind:context width={SIZE.width} height={SIZE.height} />
