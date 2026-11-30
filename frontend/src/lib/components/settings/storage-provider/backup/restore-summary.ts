import type { RestoreResult } from '#lib/types/index.ts';

const sum = (counts: Record<string, number>) =>
	Object.values(counts).reduce((total, count) => total + count, 0);

export function restoreSummary(result: RestoreResult): string | null {
	if (result.imported && result.kept) {
		const added = sum(result.imported);
		return `Added ${added === 1 ? '1 record' : `${added} records`} from the backup. ${sum(result.kept)} already here or skipped.`;
	}
	if (result.imported) return `Successfully restored ${sum(result.imported)} records`;
	return null;
}
