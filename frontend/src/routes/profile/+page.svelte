<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';

	onMount(() => {
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the path is resolved; the sign-in link result in the query is kept
		void goto(`${resolve(routes.settingsAccount)}${location.search}${location.hash}`, {
			replaceState: true
		});
	});
</script>
