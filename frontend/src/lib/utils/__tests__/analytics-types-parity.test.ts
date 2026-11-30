import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(here, path), 'utf8');
const BACKEND_QUERY = read('../../../../../backend/src/api/analytics/query-repository.ts');
const BACKEND_REPO = read('../../../../../backend/src/api/analytics/repository.ts');
const BACKEND_ANNOTATIONS = read('../../../../../backend/src/api/analytics/annotations.ts');
const BACKEND_ROUTES = read('../../../../../backend/src/api/analytics/routes.ts');
const BACKEND = [BACKEND_QUERY, BACKEND_REPO, BACKEND_ANNOTATIONS, BACKEND_ROUTES].join('\n');
const FRONTEND = read('../../types/analytics.ts');
const EXPLORE_STATE = read('../../components/analytics/explore/query-state.ts');

const ROUTE_ADDED = ['coverage?'];

function quoted(text: string): string[] {
	return [...text.matchAll(/'([^']*)'/g)].map(m => m[1] as string);
}

function backendList(name: string): string[] {
	const body = BACKEND_QUERY.match(
		new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const;`)
	)?.[1];
	if (!body) throw new Error(`${name} not found in query-repository.ts`);
	return quoted(body).sort();
}

function frontendUnion(name: string): string[] {
	const body = FRONTEND.match(new RegExp(`export type ${name} =([^;]*);`))?.[1];
	if (!body) throw new Error(`${name} not found in types/analytics.ts`);
	return quoted(body).sort();
}

function braced(src: string, open: number): string {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		if (src[i] === '{') depth++;
		if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
	}
	throw new Error('unclosed brace');
}

function interfaceBody(src: string, name: string): { body: string; base: string | null } {
	const head = src.match(new RegExp(`interface ${name}(?: extends (\\w+))?\\s*\\{`));
	if (head?.index === undefined) throw new Error(`interface ${name} not found`);
	return { body: braced(src, head.index + head[0].length - 1), base: head[1] ?? null };
}

function members(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = '';
	for (const ch of body) {
		if ('{(<['.includes(ch)) depth++;
		if ('})>]'.includes(ch)) depth--;
		if ((ch === ';' || ch === '\n') && depth === 0) {
			parts.push(current);
			current = '';
		} else current += ch;
	}
	parts.push(current);
	return parts.map(part => part.replace(/\s+/g, ' ').trim()).filter(part => part !== '');
}

type Fields = Map<string, string>;

function objectFields(body: string): Fields {
	const fields: Fields = new Map();
	for (const member of members(body)) {
		const match = member.match(/^([\w$]+)(\?)?: (.+)$/);
		if (!match) throw new Error(`can't read "${member}"`);
		const [, key = '', optional = '', type = ''] = match;
		fields.set(`${key}${optional}`, type.replace(/^\| /, ''));
	}
	return fields;
}

function interfaceFields(src: string, name: string): Fields {
	const { body, base } = interfaceBody(src, name);
	const own = objectFields(body);
	return base ? new Map([...interfaceFields(src, base), ...own]) : own;
}

function inline(type: string): string | null {
	const body = type.match(/^(?:Array<)?\{(.*)\}(?:>|\[\])?(?: \| null)?$/)?.[1];
	return body ?? null;
}

const PLAIN =
	/^(number|string|boolean|null|'[^']*'|\(?number \| null\)?\[\]|Array<number \| null>|string\[\]|number\[\]| \| )+$/;

function expectSameShape(
	label: string,
	backend: Fields,
	frontend: Fields,
	resolveBackend: (type: string) => Fields | null,
	resolveFrontend: (type: string) => Fields | null,
	allowedExtra: string[] = []
) {
	expect(backend.size, label).toBeGreaterThan(0);
	const frontendKeys = [...frontend.keys()].filter(key => !allowedExtra.includes(key)).sort();
	expect(frontendKeys, `${label}: fields and optionality`).toEqual([...backend.keys()].sort());
	for (const [key, backendType] of backend) {
		const frontendType = frontend.get(key) as string;
		const nestedBackend = resolveBackend(backendType);
		const nestedFrontend = resolveFrontend(frontendType);
		if (nestedBackend && nestedFrontend) {
			expectSameShape(
				`${label}.${key}`,
				nestedBackend,
				nestedFrontend,
				resolveBackend,
				resolveFrontend
			);
		} else if (PLAIN.test(backendType) && PLAIN.test(frontendType)) {
			const plain = (type: string) =>
				type.replace(/Array<(.+)>/, '($1)[]').replace(/^\((\w+)\)\[\]$/, '$1[]');
			expect(plain(frontendType), `${label}.${key}`).toBe(plain(backendType));
		}
	}
}

function resolver(src: string) {
	return (type: string): Fields | null => {
		const body = inline(type);
		if (body !== null) return objectFields(body);
		const named = type.match(/^(\w+)(?:\[\])?(?: \| null)?$/)?.[1];
		if (!named || !new RegExp(`interface ${named}\\b`).test(src)) return null;
		return interfaceFields(src, named);
	};
}

describe('analytics types parity with the backend', () => {
	it.each([
		['QUERY_METRICS', 'AnalyticsQueryMetric'],
		['QUERY_INTERVALS', 'AnalyticsQueryInterval'],
		['QUERY_GROUP_BYS', 'AnalyticsQueryGroupBy'],
		['QUERY_INCLUDES', 'AnalyticsQueryInclude'],
		['QUERY_COMPARES', 'AnalyticsQueryCompare'],
		['QUERY_ENERGIES', 'AnalyticsQueryEnergy']
	])('Explore offers the same %s as %s', (backendName, frontendName) => {
		const backend = backendList(backendName);
		expect(backend.length).toBeGreaterThan(0);
		expect(frontendUnion(frontendName)).toEqual(backend);
	});

	it('Explore offers each metric the same splits the API accepts', () => {
		const pairs = (src: string, name: string, aliases: Record<string, string[]>) => {
			const start = src.indexOf(`${name}:`);
			if (start < 0) throw new Error(`${name} not found`);
			const body = braced(src, src.indexOf('{', start));
			return Object.fromEntries(
				members(body.replace(/,\n/g, ';\n')).map(member => {
					const [metric = '', value = ''] = member.replace(/,$/, '').split(/:\s*/);
					return [metric, (aliases[value.trim()] ?? quoted(value)).slice().sort()];
				})
			);
		};
		const allGroupBys = backendList('QUERY_GROUP_BYS');
		const backend = pairs(BACKEND_QUERY, 'GROUP_BYS_FOR_METRIC', { ALL_GROUP_BYS: allGroupBys });
		expect(Object.keys(backend).sort()).toEqual(backendList('QUERY_METRICS'));
		expect(pairs(EXPLORE_STATE, 'SPLITS_FOR_METRIC', {})).toEqual(backend);
	});

	it.each([
		['AnalyticsQueryResult', 'AnalyticsQueryResponse', ROUTE_ADDED],
		['BucketItems', 'AnalyticsBucketItems', ROUTE_ADDED],
		['QueryCoverage', 'AnalyticsQueryCoverage', []],
		['QuickStatsData', 'QuickStatsResponse', []],
		['YearEndData', 'YearEndResponse', []]
	])('the backend %s has the same shape as the frontend %s', (backendName, frontendName, extra) => {
		expectSameShape(
			frontendName,
			interfaceFields(BACKEND, backendName),
			interfaceFields(FRONTEND, frontendName),
			resolver(BACKEND),
			resolver(FRONTEND),
			extra
		);
	});
});
