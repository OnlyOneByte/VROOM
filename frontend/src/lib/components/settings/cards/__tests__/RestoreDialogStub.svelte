<script lang="ts">
	import type { RestoreResult } from '#lib/types/index.ts';

	let {
		open = $bindable(),
		backupProviders,
		onRestore
	}: {
		open: boolean;
		backupProviders: unknown[];
		onRestore: (_result: RestoreResult) => void;
	} = $props();

	const RESTORED = {
		success: true,
		imported: { vehicles: 1 },
		photos: { total: 2, restored: 2, failed: 0, needStorage: 0, finished: true }
	} as unknown as RestoreResult;
</script>

{#if open}
	<div role="dialog" data-providers={backupProviders.length}>
		<button onclick={() => onRestore(RESTORED)}>stub finish restore</button>
	</div>
{/if}
