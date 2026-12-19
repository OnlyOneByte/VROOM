import { mount, unmount } from 'svelte';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { countUnsyncedItems } from '#lib/utils/device-data.ts';
import { offlineQueueReady } from '#lib/utils/sync/expense-outbox.ts';

export type UnsyncedChoice = 'none' | 'keep' | 'remove' | 'cancel';
export type UnsyncedPurpose = 'sign-out' | 'remove';

async function syncFirst(): Promise<void> {
	if (!onlineStatus.current) return;
	const results = await Promise.allSettled([
		import('#lib/utils/sync/sync-manager.ts').then(m => m.syncManager.syncAll()),
		import('#lib/active-trip/active-trip.svelte.ts').then(m => m.activeTrip.flush())
	]);
	for (const result of results) {
		if (result.status === 'rejected' && import.meta.env.DEV) {
			console.warn('Sync before removing data failed:', result.reason);
		}
	}
}

async function askAboutUnsynced(count: number, purpose: UnsyncedPurpose): Promise<UnsyncedChoice> {
	const { default: UnsyncedItemsDialog } =
		await import('#lib/components/sync/UnsyncedItemsDialog.svelte');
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

interface ChooseOptions {
	beforeAsk?: () => void;
}

export async function chooseForUnsynced(
	purpose: UnsyncedPurpose,
	{ beforeAsk }: ChooseOptions = {}
): Promise<UnsyncedChoice> {
	await offlineQueueReady();
	const owner = authStore.user?.id ?? null;
	if ((await countUnsyncedItems(owner)) === 0) return 'none';
	await syncFirst();
	const left = await countUnsyncedItems(owner);
	if (left === 0) return 'none';
	beforeAsk?.();
	return askAboutUnsynced(left, purpose);
}

export async function signOutOfDevice({
	beforeSignOut,
	...options
}: ChooseOptions & { beforeSignOut?: () => void } = {}): Promise<boolean> {
	const choice = await chooseForUnsynced('sign-out', options);
	if (choice === 'cancel') return false;
	beforeSignOut?.();
	await authStore.logout({ keepUnsynced: choice === 'keep' });
	return true;
}
