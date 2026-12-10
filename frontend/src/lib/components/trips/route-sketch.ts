export interface SketchPoint {
	latE6: number;
	lngE6: number;
	kind?: string;
}

export interface SketchSegment {
	d: string;
	dashed: boolean;
}

export interface RouteSketch {
	segments: SketchSegment[];
	start: { x: number; y: number };
	end: { x: number; y: number };
}

const FULL_TURN_E6 = 360_000_000;

const round = (value: number) => Math.round(value * 10) / 10;

export function routeSketch(
	points: readonly SketchPoint[],
	width: number,
	height: number,
	pad = 12
): RouteSketch | null {
	const anchor = points[0]?.lngE6 ?? 0;
	const unwrap = (lngE6: number) =>
		lngE6 + FULL_TURN_E6 * Math.round((anchor - lngE6) / FULL_TURN_E6);
	const path: SketchPoint[] = [];
	for (const point of points) {
		const previous = path.at(-1);
		const lngE6 = unwrap(point.lngE6);
		if (previous && previous.latE6 === point.latE6 && previous.lngE6 === lngE6) continue;
		path.push({ ...point, lngE6 });
	}
	const [first] = path;
	const last = path.at(-1);
	if (!first || !last || path.length < 2) return null;
	const midLat = path.reduce((sum, p) => sum + p.latE6, 0) / path.length / 1_000_000;
	const squeeze = Math.cos((midLat * Math.PI) / 180);
	const xs = path.map(p => p.lngE6 * squeeze);
	const ys = path.map(p => p.latE6);
	const minX = Math.min(...xs);
	const minY = Math.min(...ys);
	const spanX = Math.max(...xs) - minX;
	const spanY = Math.max(...ys) - minY;
	const scale = Math.min(
		spanX > 0 ? (width - 2 * pad) / spanX : Infinity,
		spanY > 0 ? (height - 2 * pad) / spanY : Infinity
	);
	const offsetX = (width - spanX * scale) / 2;
	const offsetY = (height - spanY * scale) / 2;
	const at = (i: number) => ({
		x: round(offsetX + ((xs[i] as number) - minX) * scale),
		y: round(height - offsetY - ((ys[i] as number) - minY) * scale)
	});
	const segments: SketchSegment[] = [];
	for (let i = 1; i < path.length; i++) {
		const dashed = path[i]?.kind === 'resume';
		const from = at(i - 1);
		const to = at(i);
		const previous = segments.at(-1);
		if (previous && previous.dashed === dashed) previous.d += ` L${to.x} ${to.y}`;
		else segments.push({ d: `M${from.x} ${from.y} L${to.x} ${to.y}`, dashed });
	}
	return { segments, start: at(0), end: at(path.length - 1) };
}
