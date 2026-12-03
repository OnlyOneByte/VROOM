export const COLUMN_WIDTH = 12;

export function columnWidth(bandwidth: number | undefined, grouped: boolean): number | undefined {
	if (grouped || !bandwidth || bandwidth < COLUMN_WIDTH) return undefined;
	return COLUMN_WIDTH;
}

export interface StackSegment {
	row: number;
	x: number;
	y: number;
	width: number;
	height: number;
	path?: string;
}

interface StackGeometry {
	data: Record<string, unknown>[];
	keys: string[];
	x: string;
	xScale: (_v: unknown) => number | undefined;
	yScale: (_v: number) => number;
	bandwidth: number;
	width: number;
	radius: number;
}

function roundedTop(x: number, y: number, width: number, height: number, radius: number): string {
	const r = Math.max(0, Math.min(radius, width / 2, height));
	return `M${x},${y + height}v${r - height}a${r},${r} 0 0 1 ${r},${-r}h${width - 2 * r}a${r},${r} 0 0 1 ${r},${r}v${height - r}z`;
}

export function edgeRoundedBar(
	x: number,
	y: number,
	width: number,
	height: number,
	radius: number,
	negative = false
): string {
	const max = Math.min(width, height) / 2;
	const r = Math.min(Math.max(0, radius), max);
	const [tl, tr, br, bl] = negative ? [0, 0, r, r] : [r, r, 0, 0];
	return [
		`M${x + tl},${y}`,
		`h${width - tl - tr}`,
		tr > 0 ? `a${tr},${tr} 0 0 1 ${tr},${tr}` : '',
		`v${height - tr - br}`,
		br > 0 ? `a${br},${br} 0 0 1 ${-br},${br}` : '',
		`h${-(width - br - bl)}`,
		bl > 0 ? `a${bl},${bl} 0 0 1 ${-bl},${-bl}` : '',
		`v${-(height - bl - tl)}`,
		tl > 0 ? `a${tl},${tl} 0 0 1 ${tl},${-tl}` : '',
		'z'
	]
		.filter(Boolean)
		.join(' ');
}

export function stackSegments(g: StackGeometry): StackSegment[][] {
	const inset = (g.bandwidth - g.width) / 2;
	const totals = g.data.map(() => 0);
	const tops = g.data.map(row => {
		let total = 0;
		let peak = 0;
		let top = -1;
		g.keys.forEach((key, i) => {
			const value = Number(row[key]);
			if (!Number.isFinite(value) || value === 0) return;
			const reach = Math.max(total, total + value);
			total += value;
			if (reach >= peak && reach > 0) {
				peak = reach;
				top = i;
			}
		});
		return top;
	});
	return g.keys.map((key, i) =>
		g.data.flatMap((row, r) => {
			const value = Number(row[key]);
			if (!Number.isFinite(value) || value === 0) return [];
			const below = totals[r] ?? 0;
			totals[r] = below + value;
			const a = g.yScale(below);
			const b = g.yScale(below + value);
			const segment: StackSegment = {
				row: r,
				x: (g.xScale(row[g.x]) ?? 0) + inset,
				y: Math.min(a, b),
				width: g.width,
				height: Math.abs(a - b)
			};
			if (tops[r] === i) {
				segment.path = roundedTop(segment.x, segment.y, segment.width, segment.height, g.radius);
			}
			return [segment];
		})
	);
}
