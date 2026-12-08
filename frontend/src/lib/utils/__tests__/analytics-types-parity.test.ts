import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(here, path), 'utf8');
const BACKEND_QUERY = read('../../../../../backend/src/api/analytics/query-repository.ts');
const BACKEND_ANNOTATIONS = read('../../../../../backend/src/api/analytics/annotations.ts');
const BACKEND = [
	BACKEND_QUERY,
	BACKEND_ANNOTATIONS,
	read('../../../../../backend/src/api/analytics/repository.ts'),
	read('../../../../../backend/src/api/analytics/summary.ts'),
	read('../../../../../backend/src/api/analytics/routes.ts')
].join('\n');
const FRONTEND_TYPES = read('../../types/analytics.ts');
const FRONTEND = [FRONTEND_TYPES, read('../../types/settings.ts')].join('\n');
const EXPLORE_STATE = read('../../components/analytics/explore/query-state.ts');

const ROUTE_ADDED = ['coverage?'];
const KEYS_ONLY = ['units', 'units?'];
const SAME_UNION = new Map([
	['QueryMetric', '<metric>'],
	['AnalyticsQueryMetric', '<metric>'],
	['QueryInterval', '<interval>'],
	['AnalyticsQueryInterval', '<interval>'],
	['QueryGroupBy', '<groupBy>'],
	['AnalyticsQueryGroupBy', '<groupBy>']
]);

function quoted(text: string): string[] {
	return [...text.matchAll(/'([^']*)'/g)].map(m => m[1] as string);
}

function backendList(src: string, name: string): string[] {
	const body = src.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const;`))?.[1];
	if (!body) throw new Error(`${name} not found`);
	return quoted(body).sort();
}

function frontendUnion(name: string): string[] {
	const body = FRONTEND_TYPES.match(new RegExp(`export type ${name} =([^;]*);`))?.[1];
	if (!body) throw new Error(`${name} not found in types/analytics.ts`);
	return quoted(body).sort();
}

function splitTop(text: string, separator: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = '';
	for (const ch of text) {
		if ('{(<['.includes(ch)) depth++;
		if ('})>]'.includes(ch)) depth--;
		if (ch === separator && depth === 0) {
			parts.push(current);
			current = '';
		} else current += ch;
	}
	parts.push(current);
	return parts.map(part => part.replace(/\s+/g, ' ').trim()).filter(part => part !== '');
}

function braced(src: string, open: number): string {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		if (src[i] === '{') depth++;
		if (src[i] === '}' && --depth === 0) return src.slice(open + 1, i);
	}
	throw new Error('unclosed brace');
}

function objectFields(body: string): Map<string, string> {
	const fields = new Map<string, string>();
	for (const member of splitTop(body, ';')) {
		const match = member.match(/^([\w$]+)(\?)?: (.+)$/);
		if (!match) throw new Error(`can't read "${member}"`);
		const [, key = '', optional = '', type = ''] = match;
		fields.set(`${key}${optional}`, type.replace(/^\| /, ''));
	}
	return fields;
}

function interfaceFields(src: string, name: string): Map<string, string> | null {
	const alias = src.match(new RegExp(`export type ${name} = (\\w+);`))?.[1];
	if (alias) return interfaceFields(src, alias);
	const head = src.match(new RegExp(`interface ${name}(?: extends (\\w+))?\\s*\\{`));
	if (head?.index === undefined) return null;
	const own = objectFields(braced(src, head.index + head[0].length - 1));
	const base = head[1] ? interfaceFields(src, head[1]) : null;
	return base ? new Map([...base, ...own]) : own;
}

function unwrap(type: string): string {
	const t = type.trim();
	if (!t.startsWith('(')) return t;
	let depth = 0;
	for (let i = 0; i < t.length; i++) {
		if (t[i] === '(') depth++;
		if (t[i] === ')' && --depth === 0) return i === t.length - 1 ? unwrap(t.slice(1, -1)) : t;
	}
	return t;
}

function canon(type: string, src: string): string {
	const t = unwrap(type.replace(/\s+/g, ' '));
	const parts = splitTop(t, '|');
	if (parts.length > 1)
		return parts
			.map(part => canon(part, src))
			.sort()
			.join(' | ');
	const array = t.match(/^Array<(.*)>$/)?.[1] ?? (t.endsWith('[]') ? t.slice(0, -2) : null);
	if (array !== null) {
		const item = canon(array, src);
		return item.includes(' | ') ? `(${item})[]` : `${item}[]`;
	}
	if (t.startsWith('{') && t.endsWith('}')) return canonFields(objectFields(t.slice(1, -1)), src);
	const token = SAME_UNION.get(t);
	if (token) return token;
	const named = /^\w+$/.test(t) ? interfaceFields(src, t) : null;
	return named ? canonFields(named, src) : t;
}

function canonFields(fields: Map<string, string>, src: string): string {
	const members = [...fields].map(([key, type]) => `${key}: ${canon(type, src)}`).sort();
	return `{ ${members.join('; ')} }`;
}

function keysOf(type: string, src: string): string[] {
	const t = type.replace(/\s+/g, ' ').trim();
	const fields =
		t.startsWith('{') && t.endsWith('}') ? objectFields(t.slice(1, -1)) : interfaceFields(src, t);
	if (!fields) throw new Error(`can't expand ${t}`);
	return [...fields.keys()].sort();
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
		const backend = backendList(BACKEND_QUERY, backendName);
		expect(backend.length).toBeGreaterThan(0);
		expect(frontendUnion(frontendName)).toEqual(backend);
	});

	it('Explore asks for the same annotations the API offers (QUERY_ANNOTATIONS)', () => {
		const backend = backendList(BACKEND_ANNOTATIONS, 'QUERY_ANNOTATIONS');
		const params = interfaceFields(FRONTEND_TYPES, 'AnalyticsQueryParams');
		expect(backend.length).toBeGreaterThan(0);
		expect(quoted(params?.get('annotations?') ?? '').sort()).toEqual(backend);
	});

	it('Explore offers each metric the same splits the API accepts', () => {
		const pairs = (src: string, name: string, aliases: Record<string, string[]>) => {
			const start = src.indexOf(`${name}:`);
			if (start < 0) throw new Error(`${name} not found`);
			const body = braced(src, src.indexOf('{', start));
			return Object.fromEntries(
				splitTop(body, ',').map(member => {
					const [metric = '', value = ''] = member.split(/:\s*/);
					return [metric, (aliases[value.trim()] ?? quoted(value)).slice().sort()];
				})
			);
		};
		const allGroupBys = backendList(BACKEND_QUERY, 'QUERY_GROUP_BYS');
		const backend = pairs(BACKEND_QUERY, 'GROUP_BYS_FOR_METRIC', { ALL_GROUP_BYS: allGroupBys });
		expect(Object.keys(backend).sort()).toEqual(backendList(BACKEND_QUERY, 'QUERY_METRICS'));
		expect(pairs(EXPLORE_STATE, 'SPLITS_FOR_METRIC', {})).toEqual(backend);
	});

	it.each([
		['AnalyticsQueryResult', 'AnalyticsQueryResponse', ROUTE_ADDED],
		['BucketItems', 'AnalyticsBucketItems', ROUTE_ADDED],
		['QueryCoverage', 'AnalyticsQueryCoverage', []],
		['QuickStatsData', 'QuickStatsResponse', []]
	])('the backend %s has the same shape as the frontend %s', (backendName, frontendName, extra) => {
		const backend = interfaceFields(BACKEND, backendName);
		const frontend = interfaceFields(FRONTEND, frontendName);
		if (!backend || !frontend) throw new Error(`${backendName} or ${frontendName} not found`);
		for (const key of extra) frontend.delete(key);
		expect(backend.size).toBeGreaterThan(0);
		expect([...frontend.keys()].sort(), 'fields and optionality').toEqual(
			[...backend.keys()].sort()
		);
		for (const [key, type] of backend) {
			const other = frontend.get(key) as string;
			if (KEYS_ONLY.includes(key)) {
				expect(keysOf(other, FRONTEND), key).toEqual(keysOf(type, BACKEND));
			} else {
				expect(canon(other, FRONTEND), key).toBe(canon(type, BACKEND));
			}
		}
	});
});
