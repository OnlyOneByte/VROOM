import type { LocalTrip } from '../trip-queue.ts';

export const fake = $state({
	trip: null as LocalTrip | null,
	endOpen: false,
	endProblem: null as string | null,
	elapsedMs: 0,
	proposedEndOdometer: () => 1000,
	gpsDistanceTo: () => 0,
	end: async () => undefined
});
