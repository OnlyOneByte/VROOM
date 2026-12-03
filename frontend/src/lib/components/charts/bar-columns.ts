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

export function edgeTop(
	x: number,
	y: number,
	width: number,
	height: number,
	radius: number
): string {
	const r = Math.min(Math.max(0, radius), Math.min(width, height) / 2);
	const parts = [`M${x + r},${y}`, `h${width - 2 * r}`];
	if (r > 0) parts.push(`a${r},${r} 0 0 1 ${r},${r}`);
	parts.push(`v${height - r}`, `h${-width}`, `v${-(height - r)}`);
	if (r > 0) parts.push(`a${r},${r} 0 0 1 ${r},${-r}`);
	parts.push('z');
	return parts.join(' ');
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
