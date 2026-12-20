import type { HandOverRules, PhotoCopyStatus } from '#lib/types/index.ts';

const photos = (count: number) => (count === 1 ? '1 photo' : `${count} photos`);
const invitations = (count: number) =>
	count === 1 ? '1 open invitation' : `${count} open invitations`;

export function photoChoiceDetail(
	rules: HandOverRules,
	copyPhotos: boolean,
	person: string
): string {
	if (copyPhotos) {
		return rules.copiedOriginals === 'delete'
			? `The photos are copied to ${person}'s storage, then removed from yours.`
			: `The photos are copied to ${person}'s storage. Your copies stay in your storage.`;
	}
	return rules.photosNotCopied === 'delete'
		? "The car's photos are deleted."
		: `The car's photos stay in your storage, and ${person} won't see them.`;
}

export function invitesDetail(rules: HandOverRules, person: string): string {
	return rules.pendingInvites === 'cancel'
		? "Invitations for this car that haven't been answered are cancelled."
		: `Invitations for this car that haven't been answered move to ${person}.`;
}

export function incomingInvitesLine(
	rules: HandOverRules,
	count: number | undefined
): string | null {
	if (!count || rules.pendingInvites !== 'move') return null;
	return `${invitations(count)} for this car will be yours to manage.`;
}

export function earlierCopyWarning(status: PhotoCopyStatus, person: string): string | null {
	if (status.copying > 0) {
		return `${photos(status.copying)} from when you took over this car are still being copied to your storage. ${person} can accept once that finishes.`;
	}
	if (status.stuck > 0) {
		return `${photos(status.stuck)} from when you took over this car couldn't be copied to your storage, so ${person} won't be able to open them.`;
	}
	return null;
}

export function copyStatusLine(status: PhotoCopyStatus): string {
	const car = `“${status.vehicleName}”`;
	const person = status.personName ?? 'the new owner';
	if (status.direction === 'incoming') {
		return status.stuck > 0
			? `${photos(status.stuck)} of ${car} couldn't be copied to your storage. Check that photo storage is connected in Settings.`
			: `Copying ${photos(status.copying)} of ${car} to your storage. You can open them meanwhile.`;
	}
	return status.stuck > 0
		? `${photos(status.stuck)} of ${car} couldn't be copied to ${person}'s storage.`
		: `Copying ${photos(status.copying)} of ${car} to ${person}'s storage. Keep your photo storage connected until it finishes.`;
}
