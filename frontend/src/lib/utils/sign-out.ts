import { mount, unmount } from 'svelte';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { countUnsyncedItems } from '#lib/utils/device-data.ts';
import { offlineQueueReady } from '#lib/utils/offline-storage.ts';

export type UnsyncedChoice = 'none' | 'keep' | 'remove' | 'cancel';
export type UnsyncedPurpose = 'sign-out' | 'remove';

async function syncFirst(): Promise<void> {
	if (!onlineStatus.current) return;
	try {
		const { syncManager } = await import('#lib/utils/sync/sync-manager.ts');
		await syncManager.syncAll();
	} catch (error) {
		if (import.meta.env.DEV) console.warn('Sync before removing data failed:', error);
	}
}

async function askAboutUnsynced(count: number, purpose: UnsyncedPurpose): Promise<UnsyncedChoice> {
	const { default: UnsyncedItemsDialog } = await import(
		'#lib/components/sync/UnsyncedItemsDialog.svelte'
	);
	const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	return new Promise(resolve => {
		const dialog = mount(UnsyncedItemsDialog, {
			target: document.body,
			props: {
				count,
				purpose,
				onAnswer: (choice: UnsyncedChoice) => {
					void unmount(dialog, { outro: true }).then(() => {
						if (opener?.isConnected) opener.focus();
					});
					resolve(choice);
				}
			}
		});
	});
}

export async function chooseForUnsynced(purpose: UnsyncedPurpose): Promise<UnsyncedChoice> {
	await offlineQueueReady();
	if (countUnsyncedItems() === 0) return 'none';
	await syncFirst();
	const left = countUnsyncedItems();
	return left === 0 ? 'none' : askAboutUnsynced(left, purpose);
}

export async function signOutOfDevice(): Promise<boolean> {
	const choice = await chooseForUnsynced('sign-out');
	if (choice === 'cancel') return false;
	await authStore.logout({ keepUnsynced: choice === 'keep' });
	return true;
}
