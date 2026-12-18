export interface RankingName {
	name: string;
	details?: string | undefined;
}

const PART = ' · ';

function cut(text: string, chars: number): string {
	return text.length > chars ? `${text.slice(0, Math.max(1, chars - 1)).trimEnd()}…` : text;
}

export function fullRankingLabel({ name, details }: RankingName): string {
	return details ? `${name} (${details})` : name;
}

function distinguishing(row: RankingName, rows: RankingName[]): string {
	const details = row.details ?? '';
	const others = rows.filter(other => other !== row && other.name === row.name);
	if (others.length === 0) return details;
	const kept = details
		.split(PART)
		.filter(part => !others.every(other => (other.details ?? '').split(PART).includes(part)));
	return kept.length > 0 ? kept.join(PART) : details;
}

export function fitRankingLabels(rows: RankingName[], chars: number): string[] {
	return rows.map(row => {
		const full = fullRankingLabel(row);
		if (full.length <= chars || !row.details) return cut(full, chars);
		const key = distinguishing(row, rows);
		const room = chars - key.length - 3;
		if (row.name.length <= room) return `${row.name} (${key})`;
		if (room >= 3) return `${cut(row.name, room)} (${key})`;
		return cutParts(key, chars);
	});
}

function cutParts(text: string, chars: number): string {
	if (text.length <= chars) return text;
	const parts = text.split(PART);
	let kept = parts[0] ?? '';
	for (const part of parts.slice(1)) {
		if (`${kept}${PART}${part}`.length + 1 > chars) break;
		kept = `${kept}${PART}${part}`;
	}
	return kept.length + 1 <= chars ? `${kept}…` : cut(text, chars);
}
