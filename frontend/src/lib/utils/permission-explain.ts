import type { PermissionDescriptor, VehiclePerson } from '#lib/services/permission-api.ts';

export interface RowState {
	on: boolean;
	detail: string;
}

function closure(start: string, next: (id: string) => readonly string[]): Set<string> {
	const seen = new Set([start]);
	const queue = [start];
	for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
		for (const step of next(id)) {
			if (!seen.has(step)) {
				seen.add(step);
				queue.push(step);
			}
		}
	}
	return seen;
}

export function explainer(descriptors: readonly PermissionDescriptor[]) {
	const byId = new Map(descriptors.map(d => [d.id, d]));
	const impliedBy = new Map<string, string[]>();
	for (const d of descriptors) {
		for (const target of d.implies ?? [])
			impliedBy.set(target, [...(impliedBy.get(target) ?? []), d.id]);
	}
	const withImplied = (id: string) => closure(id, p => byId.get(p)?.implies ?? []);
	const dependents = (id: string) => closure(id, p => impliedBy.get(p) ?? []);
	const denyTargets = (id: string) => {
		const own = id.endsWith('.delete') && byId.has(`${id}_own`) ? `${id}_own` : null;
		return own ? new Set([...dependents(id), ...dependents(own)]) : dependents(id);
	};
	const label = (id: string) => byId.get(id)?.label ?? id;

	return (person: VehiclePerson, permission: string, name: string): RowState => {
		const denies = person.overrides.filter(o => o.effect === 'deny');
		if (denies.some(o => o.permission === permission)) {
			return { on: false, detail: `Denied just for ${name}` };
		}
		const blocker = denies.find(o => denyTargets(o.permission).has(permission));
		if (blocker) return { on: false, detail: `Off: "${label(blocker.permission)}" is denied` };
		const granted = person.permissions.find(p => p.permission === permission);
		if (!granted) return { on: false, detail: 'Off: no role gives it' };
		if (granted.via === 'override') {
			const allows = person.overrides.filter(o => o.effect === 'allow');
			if (allows.some(o => o.permission === permission)) {
				return { on: true, detail: `Allowed just for ${name}` };
			}
			const source = allows.find(o => withImplied(o.permission).has(permission));
			if (source) return { on: true, detail: `On: comes with "${label(source.permission)}"` };
		}
		const names = new Map(person.roles.map(r => [r.id, r.name]));
		const from = granted.roleIds.map(id => names.get(id)).filter(Boolean);
		return { on: true, detail: from.length > 0 ? `On from ${from.join(' and ')}` : 'On' };
	};
}
