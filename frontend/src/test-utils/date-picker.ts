export async function warmCalendars(): Promise<void> {
	await Promise.all([
		import('#lib/components/common/date-picker-calendar.svelte'),
		import('#lib/components/common/date-range-calendar.svelte')
	]);
}
