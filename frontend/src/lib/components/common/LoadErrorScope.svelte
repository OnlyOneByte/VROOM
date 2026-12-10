<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import { provideLoadErrorScope } from './load-error-scope.ts';

	interface Props {
		count?: number;
		children: Snippet;
	}

	let { count = $bindable(0), children }: Props = $props();

	provideLoadErrorScope({
		add: () => untrack(() => (count += 1)),
		remove: () => untrack(() => (count -= 1))
	});
</script>

{@render children()}
