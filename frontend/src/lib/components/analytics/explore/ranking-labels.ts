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

function fitOne(row: RankingName, rows: RankingName[], chars: number): string {
	const full = fullRankingLabel(row);
	if (full.length <= chars || !row.details) return cut(full, chars);
	const key = distinguishing(row, rows);
	const room = chars - key.length - 3;
	if (row.name.length <= room) return `${row.name} (${key})`;
	if (room >= 3) return `${cut(row.name, room)} (${key})`;
	return cutParts(key, chars);
}

function sharedStart(a: string, b: string): number {
	let at = 0;
	while (at < a.length && a[at] === b[at]) at++;
	return at;
}

function fitTail(row: RankingName, clashes: RankingName[], rows: RankingName[], chars: number) {
	const key = distinguishing(row, rows);
	const differ = Math.min(...clashes.map(other => sharedStart(key, distinguishing(other, rows))));
	const tail = key.slice(key.lastIndexOf(' ', differ - 1) + 1);
	if (tail === key) return cut(key, chars);
	const named = `${row.name} (…${tail})`;
	return named.length <= chars ? named : cut(`…${tail}`, chars);
}

export function fitRankingLabels(rows: RankingName[], chars: number): string[] {
	const first = rows.map(row => fitOne(row, rows, chars));
	const fitted = rows.map((row, i) => {
		const clashes = rows.filter((_, j) => j !== i && first[j] === first[i]);
		return clashes.length > 0 && row.details ? fitTail(row, clashes, rows, chars) : first[i]!;
	});
	return fitted.map((label, i) =>
		fitted.indexOf(label) === i ? label : `${cut(label, chars - 3)} #${i + 1}`
	);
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
