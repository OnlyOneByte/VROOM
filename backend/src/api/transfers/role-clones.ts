import { createId } from '@paralleldrive/cuid2';

export interface Clone {
  oldId: string;
  newId: string;
  name: string;
}

export interface NamedRole {
  id?: string;
  name: string;
  scope: string;
}

const NAME_LIMIT = 50;

function freeName(name: string, taken: Set<string>): string {
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : n === 2 ? ' (copy)' : ` (copy ${n - 1})`;
    const candidate = `${name.slice(0, NAME_LIMIT - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function cloneNames(sources: NamedRole[], library: NamedRole[]): Clone[] {
  const taken = new Map<string, Set<string>>();
  const namesIn = (scope: string) => {
    const names = taken.get(scope) ?? new Set<string>();
    taken.set(scope, names);
    return names;
  };
  for (const role of library) namesIn(role.scope).add(role.name.toLowerCase());
  const chosen = new Map<NamedRole, string>();
  for (const role of sources) {
    const names = namesIn(role.scope);
    if (names.has(role.name.toLowerCase())) continue;
    names.add(role.name.toLowerCase());
    chosen.set(role, role.name);
  }
  return sources.map((role) => {
    let name = chosen.get(role);
    if (name === undefined) {
      const names = namesIn(role.scope);
      name = freeName(role.name, names);
      names.add(name.toLowerCase());
    }
    return { oldId: role.id as string, newId: createId(), name };
  });
}
