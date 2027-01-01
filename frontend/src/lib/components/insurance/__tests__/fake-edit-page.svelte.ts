const editUrl = new URL('http://localhost/insurance/p1/edit');

export const fakeEditPage = $state({
	params: { id: 'p1' } as Record<string, string>,
	get url() {
		return editUrl;
	}
});
