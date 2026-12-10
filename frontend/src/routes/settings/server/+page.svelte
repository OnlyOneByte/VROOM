<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';

	onMount(() => void goto(resolve(routes.adminSettings), { replaceState: true }));
</script>
