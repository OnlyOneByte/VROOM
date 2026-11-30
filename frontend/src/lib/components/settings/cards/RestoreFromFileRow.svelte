<script lang="ts">
	import { Upload } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import PhotoRestoreProgress from '#lib/components/settings/storage-provider/backup/PhotoRestoreProgress.svelte';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import type { PhotoRestoreStatus, RestoreResult } from '#lib/types/index.ts';

	let { onRestored }: { onRestored: () => void } = $props();

	type RestoreDialogModule =
		typeof import('#lib/components/settings/storage-provider/backup/RestoreDialog.svelte');
	let restoreDialog = $state<Promise<RestoreDialogModule | null> | null>(null);
	let open = $state(false);
	let photoRestore = $state<PhotoRestoreStatus | null>(null);

	function openRestore() {
		restoreDialog ??=
			import('#lib/components/settings/storage-provider/backup/RestoreDialog.svelte').catch(
				error => {
					restoreDialog = null;
					open = false;
					appStore.showError(`Couldn't open this dialog. ${userFacingErrorMessage(error)}`);
					return null;
				}
			);
		open = true;
	}

	const sum = (counts: Record<string, number>) =>
		Object.values(counts).reduce((total, count) => total + count, 0);

	function handleRestore(result: RestoreResult) {
		if (result.photos) photoRestore = result.photos;
		if (result.imported && result.kept) {
			const added = sum(result.imported);
			appStore.showSuccess(
				`Added ${added === 1 ? '1 record' : `${added} records`} from the backup. ${sum(result.kept)} already here or skipped.`
			);
		} else if (result.imported) {
			appStore.showSuccess(`Successfully restored ${sum(result.imported)} records`);
		}
		onRestored();
	}
</script>

<div class="space-y-3 py-3">
	<div class="flex items-center justify-between gap-4">
		<div class="min-w-0">
			<p class="font-medium">Restore from a file</p>
			<p class="text-sm text-muted-foreground">Bring your data back from an exported ZIP</p>
		</div>
		<Button variant="outline" onclick={openRestore}>
			<Upload aria-hidden="true" />
			Restore…
		</Button>
	</div>
	{#if photoRestore}
		<PhotoRestoreProgress started={photoRestore} />
	{/if}
</div>

{#if restoreDialog}
	{#await restoreDialog then module}
		{#if module}
			<module.default
				bind:open
				backupProviders={[]}
				sheetsSyncEnabled={false}
				fileOnly
				onRestore={handleRestore}
				onClose={() => {}}
			/>
		{/if}
	{/await}
{/if}
