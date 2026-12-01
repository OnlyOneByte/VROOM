export function resolveCurrentOdometer(
	currentOdometer: number | null | undefined,
	currentMileage: number | null | undefined,
	initialMileage: number | null | undefined
): number | null {
	return currentOdometer ?? currentMileage ?? initialMileage ?? null;
}
