import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import ProviderFields, {
	canClearSecret,
	credentialsUpdate,
	fieldConfig,
	fieldErrorsFrom,
	fieldsReady,
	initialFieldValues,
	type ProviderFieldsSpec
} from '../ProviderFields.svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import { STORAGE_CATALOG } from '#lib/stores/__tests__/provider-catalog-fixtures.ts';

afterEach(() => cleanup());

const DUMMY: ProviderFieldsSpec = {
	fields: [
		{ key: 'host', label: 'Host', kind: 'url', required: true, placeholder: 'https://dav.local' },
		{ key: 'port', label: 'Port', kind: 'number', required: false, default: 8080 },
		{
			key: 'mode',
			label: 'Mode',
			kind: 'select',
			required: true,
			options: [
				{ value: 'fast', label: 'Fast' },
				{ value: 'safe', label: 'Safe' }
			],
			help: 'How files are written'
		}
	],
	secrets: [{ key: 'token', label: 'Token', required: true, reenterWhenChanged: ['host'] }]
};

describe('ProviderFields', () => {
	test('a descriptor with field kinds no form had before renders without a new component', () => {
		render(ProviderFields, {
			props: {
				idPrefix: 'dummy',
				spec: DUMMY,
				stored: undefined,
				values: initialFieldValues(DUMMY, undefined),
				secretValues: {}
			}
		});
		expect(screen.getByLabelText('Host')).toHaveAttribute('type', 'url');
		expect(screen.getByLabelText('Port (optional)')).toHaveValue(8080);
		expect(screen.getByLabelText('Mode')).toHaveTextContent('Choose…');
		expect(screen.getByLabelText('Mode')).toHaveAttribute('aria-required', 'true');
		expect(screen.getByText('How files are written')).toBeInTheDocument();
		expect(screen.getByLabelText('Token')).toHaveAttribute('type', 'password');
	});

	test('readiness follows the required fields, and a stored secret is needed again only when its field changes', () => {
		const filled = { host: 'https://dav.local', port: '8080', mode: 'fast' };
		expect(fieldsReady(DUMMY, { ...filled, mode: '' }, { token: 't' }, undefined)).toBe(false);
		expect(fieldsReady(DUMMY, filled, {}, undefined)).toBe(false);
		expect(fieldsReady(DUMMY, filled, { token: 't' }, undefined)).toBe(true);

		const stored = { host: 'https://dav.local', mode: 'fast' };
		expect(fieldsReady(DUMMY, filled, {}, stored)).toBe(true);
		expect(fieldsReady(DUMMY, { ...filled, host: 'https://other.local' }, {}, stored)).toBe(false);

		const twoKeys: ProviderFieldsSpec = {
			fields: [],
			secrets: [
				{ key: 'id', label: 'Key ID', required: true },
				{ key: 'secret', label: 'Secret', required: true }
			]
		};
		expect(fieldsReady(twoKeys, {}, {}, {})).toBe(true);
		expect(fieldsReady(twoKeys, {}, { id: 'AKIA' }, {})).toBe(false);
		expect(fieldsReady(twoKeys, {}, { id: 'AKIA', secret: 's' }, {})).toBe(true);

		expect(fieldsReady(twoKeys, {}, {}, {}, ['id', 'secret'])).toBe(true);
		expect(fieldsReady(twoKeys, {}, {}, {}, ['id'])).toBe(false);
	});

	test('an optional key is needed again only when one is saved and its field changes', () => {
		const optional: ProviderFieldsSpec = {
			fields: [{ key: 'baseUrl', label: 'Base URL', kind: 'url', required: true }],
			secrets: [
				{ key: 'apiKey', label: 'API key', required: false, reenterWhenChanged: ['baseUrl'] }
			]
		};
		const stored = { baseUrl: 'http://localhost:1234/v1' };
		const moved = { baseUrl: 'http://localhost:8000/v1' };
		expect(fieldsReady(optional, moved, {}, undefined)).toBe(true);
		expect(fieldsReady(optional, moved, {}, stored, [])).toBe(true);
		expect(fieldsReady(optional, stored, {}, stored, ['apiKey'])).toBe(true);
		expect(fieldsReady(optional, moved, {}, stored, ['apiKey'])).toBe(false);
		expect(fieldsReady(optional, moved, { apiKey: 'sk-new' }, stored, ['apiKey'])).toBe(true);
	});

	test('a removed optional key is never needed, and saving it sends empty credentials', () => {
		const optional: ProviderFieldsSpec = {
			fields: [{ key: 'baseUrl', label: 'Base URL', kind: 'url', required: true }],
			secrets: [
				{ key: 'apiKey', label: 'API key', required: false, reenterWhenChanged: ['baseUrl'] }
			]
		};
		const stored = { baseUrl: 'http://localhost:1234/v1' };
		const moved = { baseUrl: 'http://localhost:8000/v1' };
		expect(fieldsReady(optional, moved, {}, stored, ['apiKey'])).toBe(false);
		expect(fieldsReady(optional, moved, {}, stored, ['apiKey'], ['apiKey'])).toBe(true);
		expect(credentialsUpdate(optional, {}, ['apiKey'])).toEqual({});
		expect(credentialsUpdate(optional, {}, [])).toBeUndefined();
		expect(credentialsUpdate(optional, { apiKey: ' sk ' }, [])).toEqual({ apiKey: 'sk' });
		const secret = optional.secrets[0] as (typeof optional.secrets)[number];
		expect(canClearSecret(optional, secret, stored, ['apiKey'])).toBe(true);
		expect(canClearSecret(optional, secret, stored, [])).toBe(false);
		expect(canClearSecret(optional, secret, undefined, ['apiKey'])).toBe(false);
		expect(canClearSecret(DUMMY, DUMMY.secrets[0] as typeof secret, stored, ['token'])).toBe(false);
		const twoOptional: ProviderFieldsSpec = {
			fields: [],
			secrets: [
				{ key: 'id', label: 'Key ID', required: false },
				{ key: 'secret', label: 'Secret', required: false }
			]
		};
		const first = twoOptional.secrets[0] as typeof secret;
		expect(canClearSecret(twoOptional, first, stored, ['id', 'secret'])).toBe(false);
	});

	test('an S3 endpoint change asks for both saved keys again, as the server will', async () => {
		const s3 = STORAGE_CATALOG.find(entry => entry.id === 's3') as ProviderFieldsSpec;
		const stored = { endpoint: 'https://s3.example.com', bucket: 'b', region: 'us-east-1' };
		render(ProviderFields, {
			props: {
				idPrefix: 's3',
				spec: s3,
				stored,
				savedSecrets: ['accessKeyId', 'secretAccessKey'],
				values: { ...stored },
				secretValues: {}
			}
		});
		expect(screen.getByLabelText('Access Key ID')).not.toBeRequired();
		await fireEvent.input(screen.getByLabelText('Endpoint'), {
			target: { value: 'https://other.example.com' }
		});
		expect(screen.getByLabelText('Access Key ID')).toBeRequired();
		expect(screen.getByLabelText('Secret Access Key')).toBeRequired();
		const moved = { ...stored, endpoint: 'https://other.example.com' };
		expect(fieldsReady(s3, moved, {}, stored, ['accessKeyId', 'secretAccessKey'])).toBe(false);
	});

	test('optional fields and secrets say so in their label, and required ones show the asterisk', () => {
		render(ProviderFields, {
			props: {
				idPrefix: 'mixed',
				spec: {
					fields: [
						{ key: 'host', label: 'Host', kind: 'url', required: true },
						{ key: 'port', label: 'Port', kind: 'number', required: false }
					],
					secrets: [
						{ key: 'apiKey', label: 'API key', required: false },
						{ key: 'token', label: 'Token', required: true }
					]
				},
				stored: undefined,
				values: {},
				secretValues: {}
			}
		});
		expect(screen.getByLabelText('Port (optional)')).not.toBeRequired();
		expect(screen.getByLabelText('API key (optional)')).not.toBeRequired();
		expect(screen.getByLabelText('Host')).toBeRequired();
		expect(screen.getByLabelText('Token')).toBeRequired();
		expect(screen.getAllByText('*')).toHaveLength(2);
	});

	test('a saved optional key that must be entered again loses "(optional)" and gets the asterisk', async () => {
		const stored = { baseUrl: 'http://localhost:1234/v1' };
		render(ProviderFields, {
			props: {
				idPrefix: 'local-llm',
				spec: {
					fields: [{ key: 'baseUrl', label: 'Base URL', kind: 'url', required: true }],
					secrets: [
						{ key: 'apiKey', label: 'API key', required: false, reenterWhenChanged: ['baseUrl'] }
					]
				},
				stored,
				savedSecrets: ['apiKey'],
				values: { ...stored },
				secretValues: {}
			}
		});
		expect(screen.getByLabelText('API key (optional)')).not.toBeRequired();
		await fireEvent.input(screen.getByLabelText('Base URL'), {
			target: { value: 'http://localhost:8000/v1' }
		});
		expect(screen.queryByLabelText('API key (optional)')).toBeNull();
		expect(screen.getByLabelText('API key')).toBeRequired();
		expect(screen.getAllByText('*')).toHaveLength(2);
	});

	test('spaces around an address are not a change that asks for the secret again', () => {
		const stored = { host: 'https://dav.local', mode: 'fast' };
		const spaced = { host: ' https://dav.local  ', port: '', mode: 'fast' };
		expect(fieldsReady(DUMMY, spaced, {}, stored, ['token'])).toBe(true);
		expect(
			fieldsReady(DUMMY, { ...spaced, host: 'https://dav2.local' }, {}, stored, ['token'])
		).toBe(false);
		const storedWithSpaces = { host: '  https://dav.local ', mode: 'fast' };
		const typed = { host: 'https://dav.local', port: '', mode: 'fast' };
		expect(fieldsReady(DUMMY, typed, {}, storedWithSpaces, ['token'])).toBe(true);
	});

	test('only a secret the server says is stored offers to keep its saved value', () => {
		render(ProviderFields, {
			props: {
				idPrefix: 'dummy',
				spec: DUMMY,
				stored: { host: 'https://dav.local', mode: 'fast' },
				savedSecrets: [],
				values: { host: 'https://dav.local', port: '', mode: 'fast' },
				secretValues: {}
			}
		});
		expect(screen.getByLabelText('Token')).toHaveAttribute('placeholder', 'Enter Token');
		expect(screen.getByLabelText('Token')).toBeRequired();
	});

	test('typing one stored key asks for the other, in the markup as well as for Save', async () => {
		const keys: ProviderFieldsSpec = {
			fields: [],
			secrets: [
				{ key: 'id', label: 'Key ID', required: true },
				{ key: 'secret', label: 'Secret', required: true }
			]
		};
		render(ProviderFields, {
			props: {
				idPrefix: 'keys',
				spec: keys,
				stored: {},
				savedSecrets: ['id', 'secret'],
				values: {},
				secretValues: {}
			}
		});
		const secret = screen.getByLabelText('Secret');
		expect(secret).toHaveAttribute('placeholder', 'Saved, leave blank to keep');
		expect(secret).not.toBeRequired();

		await fireEvent.input(screen.getByLabelText('Key ID'), { target: { value: 'AKIA-new' } });

		expect(secret).toHaveAttribute('placeholder', 'Enter Secret');
		expect(secret).toBeRequired();
	});

	test('config keeps typed values and drops blanks', () => {
		expect(fieldConfig(DUMMY, { host: ' https://dav.local ', port: '9000', mode: '' })).toEqual({
			host: 'https://dav.local',
			port: 9000
		});
	});

	test('a backend issue for a field shows under that field', () => {
		const error = new ApiError('Invalid', 400, {
			issues: [{ path: ['host'], message: 'Host must use https' }]
		});
		const errors = fieldErrorsFrom(error, DUMMY);
		expect(errors).toEqual({ host: 'Host must use https' });

		render(ProviderFields, {
			props: {
				idPrefix: 'dummy',
				spec: DUMMY,
				stored: undefined,
				values: initialFieldValues(DUMMY, undefined),
				secretValues: {},
				errors
			}
		});
		expect(screen.getByLabelText('Host')).toHaveAttribute('aria-invalid', 'true');
		expect(screen.getByRole('alert')).toHaveTextContent('Host must use https');
	});
});
