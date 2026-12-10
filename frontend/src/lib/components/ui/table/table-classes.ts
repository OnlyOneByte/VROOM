export const tableClasses = {
	container: 'relative w-full overflow-x-auto',
	table: 'w-full caption-bottom text-sm',
	caption: 'text-muted-foreground mt-4 text-sm',
	header: '[&_tr]:border-b',
	body: '[&_tr:last-child]:border-0',
	row: 'hover:[&,&>svelte-css-wrapper]:[&>th,td]:bg-muted/50 data-[state=selected]:bg-muted border-b transition-colors',
	head: 'text-foreground h-10 whitespace-nowrap bg-clip-padding px-2 text-left align-middle font-medium [&:has([role=checkbox])]:pr-0',
	cell: 'whitespace-nowrap bg-clip-padding p-2 align-middle [&:has([role=checkbox])]:pr-0'
} as const;
