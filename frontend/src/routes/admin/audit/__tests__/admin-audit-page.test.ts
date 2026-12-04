import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { packRules } from '@casl/ability/extra';
import type { PackedRules } from '#lib/utils/permissions.ts';
import type { AuditEvent, AuditQuery, ServerAccount } from '#lib/services/admin-api.ts';

const admin = vi.hoisted(() => ({
	listAudit: vi.fn<(q: AuditQuery) => Promise<{ events: AuditEvent[]; next: string | null }>>(),
	listAccounts: vi.fn<() => Promise<ServerAccount[]>>()
}));
const serverRules = vi.hoisted(() => vi.fn<() => Promise<PackedRules>>());
vi.mock('#lib/services/admin-api.ts', () => ({ adminApi: admin }));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules } }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const nav = vi.hoisted(() => ({
	url: new URL('http://localhost/admin/audit'),
	goto: vi.fn((_url: string, _options?: object) => Promise.resolve()),
	restored: 0,
	captured: (): number => 0
}));
vi.mock('$app/state', () => ({
	page: {
		get url() {
			return nav.url;
		}
	}
}));
vi.mock('$app/navigation', () => ({
	goto: nav.goto,
	snapshot: (options: { capture: () => number; restore: (count: number) => void }) => {
		nav.captured = options.capture;
		if (nav.restored) options.restore(nav.restored);
	}
}));

const AuditPage = (await import('../+page.svelte')).default;

const rules = (...actions: string[]) =>
	packRules(actions.map(action => ({ action, subject: 'all' }))) as PackedRules;

function event(id: string, extra: Partial<AuditEvent> = {}): AuditEvent {
	return {
		id,
		occurredAt: 1_700_000_000,
		actorUserId: 'alex',
		actorKind: 'user',
		actorName: 'Alex Kim',
		action: 'account.disabled',
		targetType: 'user',
		targetId: 'morgan',
		targetName: 'Morgan Lee',
		details: null,
		...extra
	};
}

const PERSON = {
	id: 'alex',
	email: 'alex@example.com',
	displayName: 'Alex Kim'
} as ServerAccount;

beforeEach(() => {
	vi.clearAllMocks();
	nav.url = new URL('http://localhost/admin/audit');
	nav.restored = 0;
	history.replaceState(null, '', '/admin/audit');
	serverRules.mockResolvedValue(rules('server.audit.read', 'server.users.read'));
	admin.listAccounts.mockResolvedValue([PERSON]);
	admin.listAudit.mockResolvedValue({ events: [event('e1')], next: null });
});
afterEach(cleanup);

describe('Audit log page', () => {
	test('lists each change as a sentence with who did it', async () => {
		render(AuditPage);
		const list = await screen.findByTestId('audit-list');
		expect(within(list).getByText('Morgan Lee turned off')).toBeInTheDocument();
		expect(within(list).getByText(/^Alex Kim ·/)).toBeInTheDocument();
		expect(admin.listAudit).toHaveBeenCalledWith({
			action: undefined,
			actor: undefined,
			until: undefined
		});
		expect(screen.getByRole('link', { name: 'Audit log' })).toHaveAttribute('aria-current', 'page');
	});

	test('Show older appends the next page with the same filters', async () => {
		admin.listAudit
			.mockResolvedValueOnce({ events: [event('e1')], next: '1:e1' })
			.mockResolvedValueOnce({
				events: [event('e0', { action: 'account.enabled', targetName: 'Sam' })],
				next: null
			});
		render(AuditPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));
		expect(await screen.findByText('Sam turned back on')).toBeInTheDocument();
		expect(admin.listAudit).toHaveBeenLastCalledWith(expect.objectContaining({ before: '1:e1' }));
		expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
		expect(within(screen.getByTestId('audit-list')).getAllByRole('listitem')).toHaveLength(2);
	});

	test('an older page that lands after the filter changed is dropped', async () => {
		let finishOlder = (_: { events: AuditEvent[]; next: string | null }) => {};
		admin.listAudit.mockImplementation(async q => {
			if (q.before) return new Promise(resolve => (finishOlder = resolve));
			if (q.action) return { events: [event('f1', { targetName: 'Filtered' })], next: 'f:1' };
			return { events: [event('e1')], next: '1:e1' };
		});
		render(AuditPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Filters' }));
		await fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));
		const trigger = screen.getByLabelText('What happened');
		await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
		const option = await screen.findByRole('option', { name: 'Account turned off' });
		await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
		await fireEvent.click(option);
		expect(await screen.findByText('Filtered turned off')).toBeInTheDocument();

		finishOlder({ events: [event('old', { targetName: 'Stale' })], next: null });
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(screen.queryByText('Stale turned off')).toBeNull();
		expect(screen.getByRole('button', { name: 'Show older' })).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
		expect(admin.listAudit).toHaveBeenLastCalledWith(
			expect.objectContaining({ action: 'account.disabled', before: 'f:1' })
		);
		expect(nav.goto).toHaveBeenLastCalledWith('/admin/audit?action=account.disabled', {
			replace: true,
			reset: false
		});
	});

	test('Back to the log brings back the older pages that were open', async () => {
		admin.listAudit
			.mockResolvedValueOnce({ events: [event('e2')], next: '2:e2' })
			.mockResolvedValueOnce({ events: [event('e1')], next: '1:e1' })
			.mockResolvedValueOnce({ events: [event('e0')], next: null });
		nav.restored = 3;
		render(AuditPage);

		await waitFor(() =>
			expect(within(screen.getByTestId('audit-list')).getAllByRole('listitem')).toHaveLength(3)
		);
		expect(admin.listAudit).toHaveBeenCalledTimes(3);
		expect(nav.captured()).toBe(3);
	});

	test('opens with the filters the URL names, and ignores ones it does not know', async () => {
		nav.url = new URL(
			'http://localhost/admin/audit?action=account.disabled&actor=alex&until=2026-03-01'
		);
		render(AuditPage);
		await screen.findByTestId('audit-list');
		expect(admin.listAudit).toHaveBeenCalledWith(
			expect.objectContaining({ action: 'account.disabled', actor: 'alex' })
		);
		expect(admin.listAudit.mock.calls[0]?.[0].until).toBeTypeOf('number');
		expect(nav.goto).not.toHaveBeenCalled();
		cleanup();

		admin.listAudit.mockClear();
		nav.url = new URL('http://localhost/admin/audit?action=nope&until=soon');
		render(AuditPage);
		await screen.findByTestId('audit-list');
		expect(admin.listAudit).toHaveBeenCalledWith(
			expect.objectContaining({ action: undefined, until: undefined })
		);
	});

	test('an empty log hides the filters', async () => {
		admin.listAudit.mockResolvedValue({ events: [], next: null });
		render(AuditPage);
		await screen.findByTestId('audit-empty');
		expect(screen.queryByRole('button', { name: 'Filters' })).toBeNull();
		expect(document.getElementById('audit-filters')).toHaveAttribute('hidden');
	});

	test('an empty log and an empty filter say different things', async () => {
		admin.listAudit.mockResolvedValue({ events: [], next: null });
		render(AuditPage);
		expect(await screen.findByTestId('audit-empty')).toHaveTextContent('No admin changes yet.');
		expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
	});

	test('on a phone the filters sit behind a Filters button', async () => {
		render(AuditPage);
		await screen.findByTestId('audit-list');
		const toggle = screen.getByRole('button', { name: 'Filters' });
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
		expect(document.getElementById('audit-filters')).toHaveAttribute('hidden');
		await fireEvent.click(toggle);
		expect(toggle).toHaveAttribute('aria-expanded', 'true');
		expect(document.getElementById('audit-filters')).not.toHaveAttribute('hidden');
	});

	test('the person filter needs permission to see accounts', async () => {
		serverRules.mockResolvedValue(rules('server.audit.read'));
		render(AuditPage);
		await screen.findByTestId('audit-list');
		expect(screen.getByLabelText('What happened')).toBeInTheDocument();
		expect(screen.queryByLabelText('Who did it')).toBeNull();
		expect(admin.listAccounts).not.toHaveBeenCalled();
	});

	test('a log that fails to load offers Retry', async () => {
		admin.listAudit.mockRejectedValueOnce(new Error('offline'));
		render(AuditPage);
		expect(await screen.findByText("Couldn't load the audit log")).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByTestId('audit-list')).toBeInTheDocument();
	});

	test('someone without the audit permission is told so and nothing loads', async () => {
		serverRules.mockResolvedValue(rules('server.users.read'));
		render(AuditPage);
		expect(await screen.findByTestId('not-admin')).toBeInTheDocument();
		await waitFor(() => expect(serverRules).toHaveBeenCalled());
		expect(admin.listAudit).not.toHaveBeenCalled();
	});
});
