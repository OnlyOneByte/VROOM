import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../../../config';
import type { UserProvider } from '../../../db/schema';
import { FakeGoogleStore, makeFakeDrive } from '../../../test-helpers/fake-google-clients';
import {
  FakePhotosStore,
  makeFakePhotosClient,
} from '../../../test-helpers/fake-google-photos-client';
import { KEYED_FAKE_GEO, KEYED_GEO_QUERY_PARAM } from '../../../test-helpers/fake-keyed-geocoder';
import { startFakeWebDav } from '../../../test-helpers/fake-webdav-server';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { AUTH_SUBJECTS } from '../../../test-helpers/provider-contracts/auth-subjects';
import { describeDialectContract } from '../../../test-helpers/provider-contracts/database';
import { DATABASE_SUBJECTS } from '../../../test-helpers/provider-contracts/database-subjects';
import { describeDescriptorContract } from '../../../test-helpers/provider-contracts/descriptor';
import {
  describeGeoContract,
  type GeoContractSubject,
} from '../../../test-helpers/provider-contracts/geo';
import {
  describeImportContract,
  type ImportContractSubject,
} from '../../../test-helpers/provider-contracts/import';
import {
  describeModelContract,
  type ModelContractSubject,
} from '../../../test-helpers/provider-contracts/model';
import { describeOcrContract } from '../../../test-helpers/provider-contracts/ocr';
import { describeStorageContract } from '../../../test-helpers/provider-contracts/storage';
import { STORAGE_CHECKS } from '../../../test-helpers/provider-contracts/storage-checks';
import { AUTH_PROVIDERS } from '../../auth/providers/registry';
import { IMPORT_FORMATS, IMPORT_PROVIDERS } from '../../expenses/import-mapping-presets';
import { backupStrategyRegistry } from '../../sync/backup-strategy-registry';
import '../../sync/init';
import { ALLOW_PRIVATE } from '../../../utils/outbound-url';
import type { Capability } from '../descriptor';
import { GEO_PROVIDERS } from '../domains/geo/registry';
import type { LlmProvider } from '../domains/llm/llm-provider';
import { getLlmProvider, LLM_PROVIDERS } from '../domains/llm/registry';
import type { ModelCapability, ModelProviderDescriptor } from '../domains/model/model-descriptor';
import { FakeStorageProvider } from '../domains/storage/fake-provider';
import { GoogleDriveProvider } from '../domains/storage/google-drive-provider';
import { GooglePhotosProvider } from '../domains/storage/google-photos-provider';
import {
  getStorageProviderRegistry,
  STORAGE_PROVIDERS,
  type StorageProviderType,
} from '../domains/storage/registry';
import type { StorageProvider } from '../domains/storage/storage-provider';
import { WebDavProvider } from '../domains/storage/webdav-provider';
import { stopLocalOcr } from '../domains/vlm/local-ocr';
import { BUILTIN_VISION_PROVIDERS, VISION_PROVIDERS } from '../domains/vlm/registry';
import type { VlmProvider } from '../domains/vlm/vlm-provider';
import { PROVIDER_KINDS } from '../kinds';
import { PROVIDER_REGISTRIES } from '../registries';
import { GoogleDriveService } from '../services/google-drive-service';
import { GooglePhotosService } from '../services/google-photos-service';

const BACKEND_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const S3_RUNNER = join(
  BACKEND_ROOT,
  'src',
  'test-helpers',
  'provider-contracts',
  's3-contract-run.ts'
);

const webDav = startFakeWebDav();
afterAll(() => webDav.stop());

const IN_PROCESS_STORAGE: Record<Exclude<StorageProviderType, 's3'>, () => StorageProvider> = {
  fake: () => new FakeStorageProvider(),
  'google-drive': () =>
    new GoogleDriveProvider(
      'refresh',
      new GoogleDriveService('refresh', makeFakeDrive(new FakeGoogleStore()))
    ),
  'google-photos': () =>
    new GooglePhotosProvider(
      'refresh',
      new GooglePhotosService('refresh', makeFakePhotosClient(new FakePhotosStore()))
    ),
  webdav: () =>
    new WebDavProvider(
      { url: webDav.url, username: webDav.username },
      webDav.password,
      ALLOW_PRIVATE
    ),
};

for (const [type, make] of Object.entries(IN_PROCESS_STORAGE)) {
  describeStorageContract(type, make);
}

async function runS3Contract(): Promise<{
  results: { name: string; error: string | null }[];
  stderr: string;
}> {
  const proc = Bun.spawn([process.execPath, '--env-file=/dev/null', S3_RUNNER], {
    cwd: BACKEND_ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      DATABASE_URL: ':memory:',
      PROVIDER_ENCRYPTION_KEY: '0'.repeat(64),
      PRIVATE_PROVIDER_ENDPOINTS: 'allow',
    },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20_000,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  try {
    return { results: JSON.parse(stdout.trim().split('\n').at(-1) ?? ''), stderr };
  } catch {
    return { results: [], stderr };
  }
}

const s3 = await runS3Contract();

describe('s3 storage contract (real client, local fake S3, own process)', () => {
  const { results, stderr } = s3;
  test('the runner ran every storage check', () => {
    expect(
      results.map((r) => r.name),
      stderr
    ).toEqual(STORAGE_CHECKS.map((c) => c.name));
  });
  for (const result of results) {
    test(result.name, () => {
      expect(result.error).toBeNull();
    });
  }
});

describe('storage descriptor features hold for every type', () => {
  test('s3 identity is stable for the same config', () => {
    const config = { endpoint: 'https://s3.example.com', bucket: 'b', region: 'r' };
    const identity = STORAGE_PROVIDERS.s3.identity(config);
    expect(identity).toBeTruthy();
    expect(STORAGE_PROVIDERS.s3.identity({ ...config })).toBe(identity);
  });

  let app: TestApp;
  beforeEach(async () => {
    app = await createTestApp();
  }, SETUP_TIMEOUT_MS);
  afterEach(() => app.close());

  function backupContext(type: string, enabled: boolean) {
    return {
      userId: app.user.id,
      displayName: 'Contract',
      providerId: `p-${type}`,
      providerRow: { id: `p-${type}`, providerType: type, config: {} } as UserProvider,
      decryptedCredentials: { refreshToken: 'refresh' },
      providerConfig: { enabled, folderPath: 'Backups', retentionCount: 1 },
      zipBuffer: Buffer.from('zip'),
    };
  }

  test('a ZIP backup runs only when the provider ZIP flag is on', async () => {
    const fake = new FakeStorageProvider();
    const built = spyOn(getStorageProviderRegistry(), 'createProviderInstance').mockResolvedValue(
      fake
    );
    try {
      const zipTypes = Object.entries(STORAGE_PROVIDERS)
        .filter(([, descriptor]) => !descriptor.features.photoOnly)
        .map(([type]) => type);
      expect(zipTypes.length).toBeGreaterThan(0);
      for (const type of zipTypes) {
        const strategy = backupStrategyRegistry.get(type);
        expect(strategy, type).toBeDefined();
        const off = await strategy?.execute(backupContext(type, false));
        expect(off?.capabilities.zip, type).toBeUndefined();
      }
      expect(built).not.toHaveBeenCalled();

      const zipOnly = zipTypes.filter(
        (type) => !STORAGE_PROVIDERS[type as StorageProviderType].features.backupSheets
      );
      const uploads = spyOn(fake, 'upload');
      for (const type of zipOnly) {
        const on = await backupStrategyRegistry.get(type)?.execute(backupContext(type, true));
        expect(on?.capabilities.zip?.success, type).toBe(true);
      }
      expect(uploads).toHaveBeenCalledTimes(zipOnly.length);
      for (const [params] of uploads.mock.calls) {
        expect(params.rawPath).toBe('Backups');
        expect(params.fileName).toMatch(/^vroom-backup-.*\.zip$/);
      }
    } finally {
      built.mockRestore();
    }
  });
});

const LLM_REQUEST = { messages: [{ role: 'user' as const, content: 'hi' }], tools: [] };
const RECEIPT = { data: Buffer.from('image'), mimeType: 'image/jpeg' };

const OPENAI = {
  credential: { header: 'authorization', value: (key: string) => `Bearer ${key}` },
  okResponse: { choices: [{ message: { content: '{}' } }] },
  path: '/chat/completions',
};
const ANTHROPIC = {
  credential: { header: 'x-api-key', value: (key: string) => key },
  okResponse: { content: [{ type: 'text', text: '{}' }] },
  path: '/v1/messages',
};
const GEMINI = {
  credential: { query: 'key' },
  okResponse: { candidates: [{ content: { parts: [{ text: '{}' }] } }] },
  path: '/v1beta/models/{model}:generateContent',
};
const WIRE = {
  'openai-compatible': OPENAI,
  ollama: OPENAI,
  'lm-studio': OPENAI,
  vllm: OPENAI,
  openrouter: OPENAI,
  anthropic: ANTHROPIC,
  gemini: GEMINI,
};

function modelSubjects<P>(
  table: Record<keyof typeof WIRE, ModelProviderDescriptor<ModelCapability, P>>,
  invoke: (instance: P) => Promise<unknown>
): Record<keyof typeof WIRE, ModelContractSubject<P>> {
  const ids = Object.keys(WIRE) as (keyof typeof WIRE)[];
  return Object.fromEntries(
    ids.map((id) => [
      id,
      {
        ...WIRE[id],
        create: table[id].create,
        invoke,
        keyRequired: table[id].secrets.some((secret) => secret.required),
      },
    ])
  ) as Record<keyof typeof WIRE, ModelContractSubject<P>>;
}

const LLM_SUBJECTS: Record<
  keyof typeof LLM_PROVIDERS,
  ModelContractSubject<LlmProvider>
> = modelSubjects<LlmProvider>(LLM_PROVIDERS, (p) => p.chat(LLM_REQUEST));

const VISION_SUBJECTS: Record<
  keyof typeof VISION_PROVIDERS,
  ModelContractSubject<VlmProvider>
> = modelSubjects<VlmProvider>(VISION_PROVIDERS, (p) => p.extractReceipt(RECEIPT));

for (const [id, subject] of Object.entries(LLM_SUBJECTS)) {
  describeModelContract(`ai.llm/${id}`, subject);
}
for (const [id, subject] of Object.entries(VISION_SUBJECTS)) {
  describeModelContract(`ai.vision/${id}`, subject);
}
const OCR_SUBJECTS: Record<keyof typeof BUILTIN_VISION_PROVIDERS, () => Promise<void>> = {
  'local-ocr': stopLocalOcr,
};

for (const [id, stop] of Object.entries(OCR_SUBJECTS)) {
  const builtin = BUILTIN_VISION_PROVIDERS[id as keyof typeof BUILTIN_VISION_PROVIDERS];
  describeOcrContract(`ai.vision/${id}`, builtin.create, stop);
}

const GEO_SUBJECTS: Record<keyof typeof GEO_PROVIDERS, GeoContractSubject> = {
  nominatim: {
    create: GEO_PROVIDERS.nominatim.create,
    features: GEO_PROVIDERS.nominatim.features,
    path: '/reverse',
    coordinates: { lat: 'lat', lng: 'lon' },
    credential: null,
    okResponse: {
      lat: '47.6063',
      lon: '-122.3321',
      category: 'amenity',
      type: 'fuel',
      name: 'Pike Fuel',
      display_name: 'Pike Fuel, 12, Pike Street, Seattle, United States',
    },
  },
  photon: {
    create: GEO_PROVIDERS.photon.create,
    features: GEO_PROVIDERS.photon.features,
    path: '/reverse',
    coordinates: { lat: 'lat', lng: 'lon' },
    credential: null,
    okResponse: {
      type: 'FeatureCollection',
      features: [
        {
          geometry: { type: 'Point', coordinates: [-122.3321, 47.6063] },
          properties: { name: 'Plug Point', osm_key: 'amenity', osm_value: 'charging_station' },
        },
      ],
    },
  },
};

for (const [id, subject] of Object.entries(GEO_SUBJECTS)) {
  describeGeoContract(`geo/${id}`, subject);
}

describeGeoContract('geo/keyed-fake (test-only vendor)', {
  create: KEYED_FAKE_GEO.create,
  features: KEYED_FAKE_GEO.features,
  path: '/reverse',
  coordinates: { lat: 'lat', lng: 'lon' },
  credential: { query: KEYED_GEO_QUERY_PARAM },
  okResponse: {
    features: [{ geometry: { coordinates: [-122.3321, 47.6063] }, properties: { name: 'Depot' } }],
  },
});
describeDescriptorContract('geo/keyed-fake (test-only vendor)', KEYED_FAKE_GEO);

for (const [capability, { descriptors }] of Object.entries(PROVIDER_REGISTRIES)) {
  for (const [id, descriptor] of Object.entries(descriptors)) {
    describeDescriptorContract(`${capability}/${id}`, descriptor);
  }
}

const FUELIO_EXPORT = `"## Vehicle"
"Name","Description","DistUnit","FuelUnit","ConsumptionUnit","ImportCSVDateFormat","VIN","Insurance","Plate","Make","Model","Year","TankCount","Tank1Type","Tank2Type"
"Golf","Daily driver","0","0","2","yyyy-MM-dd","","","ABC-123","Volkswagen","Golf","2018","1","0","0"

"## Log"
"Data","Odo (km)","Fuel (litres)","Full","Price (optional)","mpg (optional)","latitude (optional)","longitude (optional)","City (optional)","Notes (optional)","Missed","TankNumber","FuelType","VolumePrice","StationID (optional)"
"2024-01-05","45210","42.10","1","68.90",,,,,"first fill",0,"1","0","1.636",
"2024-01-19","45620","20.00","0","32.80",,,,,"partial top-up",1,"1","0","1.640",

"## CostCategories"
"CostTypeID","Name","priority","color"
"1","Service","0","#795548"

"## Costs"
"CostTitle","Date","Odo","CostTypeID","Notes","Cost","flag","idR","read","RemindOdo","RemindDate","isTemplate","RepeatOdo","RepeatMonths"
"Oil change","2024-01-10","45300","1","5W-30","89.00","0","0","1","0","2011-01-01","0","0","0"
`;

const IMPORT_SUBJECTS: Record<string, ImportContractSubject> = {
  fuelio: {
    sample: FUELIO_EXPORT,
    rows: 3,
    first: {
      category: 'fuel',
      expenseAmount: 6890,
      mileage: 28092,
      volume: 11.122,
      day: '2024-01-05',
    },
  },
  fuelly: {
    sample: [
      'Date,Odometer,Fill Amount,Price,Fuel Type,Notes',
      '03/01/2026,30000,9,36.00,Gas,first fill',
      '03/15/2026,30310,8.5,34.10,Gas,top-up',
    ].join('\n'),
    rows: 2,
    first: { category: 'fuel', expenseAmount: 3600, mileage: 30000, volume: 9, day: '2026-03-01' },
  },
  drivvo: {
    sample: [
      'Date,Odometer,Total price,Price per unit,Volume,Type of fuel,Observation',
      '01/03/2026,48280,52.00,1.53,34,Gas,first fill',
      '15/03/2026,48790,49.30,1.45,34,Gas,top-up',
    ].join('\n'),
    rows: 2,
    first: {
      category: 'fuel',
      expenseAmount: 5200,
      mileage: 30000,
      volume: 8.982,
      day: '2026-03-01',
    },
  },
  'simply-auto': {
    sample: [
      'Row ID,Vehicle ID,Odometer,Qty,Partial Tank,Missed Fill Up,Total Cost,Distance Travelled,Eff,Octane,Fuel Brand,Filling Station,Notes,Day,Month,Year,Receipt Path,Latitude,Longitude,Record Type,Record Desc',
      '50088,Ford EcoSport,1000.0,50.0,0,1,4022.5,0.0,0.0,0.0,,MAULI PUMP,,20,1,2020,,0.0,0.0,0,Fuel Record',
      '50089,Ford EcoSport,1100.0,0.0,0,0,3000.0,0.0,0.0,0.0,null,TALERA FORD,,21,1,2020,,18.66294,73.774527,1,Oil change',
    ].join('\n'),
    rows: 2,
    first: {
      category: 'fuel',
      expenseAmount: 402250,
      mileage: 1000,
      volume: 50,
      day: '2020-01-20',
    },
  },
};

for (const format of IMPORT_FORMATS) {
  const subject = IMPORT_SUBJECTS[format.id];
  if (!subject) continue;
  const others = Object.fromEntries(
    Object.entries(IMPORT_SUBJECTS).filter(([id]) => id !== format.id)
  );
  describeImportContract(`import/${format.id}`, format, subject, others);
}

for (const [id, subject] of Object.entries(DATABASE_SUBJECTS)) {
  describeDialectContract(`database/${id}`, subject);
}

describe('provider contract coverage', () => {
  const CAPABILITY_SUBJECTS: Record<Capability, string[]> = {
    storage: [...Object.keys(IN_PROCESS_STORAGE), 's3'],
    auth: Object.keys(AUTH_SUBJECTS),
    'ai.llm': Object.keys(LLM_SUBJECTS),
    'ai.vision': [...Object.keys(VISION_SUBJECTS), ...Object.keys(OCR_SUBJECTS)],
    import: Object.keys(IMPORT_SUBJECTS),
    geo: Object.keys(GEO_SUBJECTS),
    database: Object.keys(DATABASE_SUBJECTS),
  };

  const vendorIds = (capability: Capability) =>
    Object.keys(
      capability === 'auth' ? AUTH_PROVIDERS : PROVIDER_REGISTRIES[capability].descriptors
    ).sort();

  test('every provider kind has a capability contract', () => {
    expect(Object.keys(CAPABILITY_SUBJECTS).sort()).toEqual(Object.keys(PROVIDER_KINDS).sort());
  });

  test('a server-only kind has no user rows, and none of its providers can be picked', () => {
    const serverOnly = Object.entries(PROVIDER_KINDS)
      .filter(([, kind]) => 'serverOnly' in kind && kind.serverOnly)
      .map(([capability]) => capability as Capability);
    expect(serverOnly).toEqual(['database']);
    for (const capability of serverOnly) {
      const registry = PROVIDER_REGISTRIES[capability] as {
        userRows?: unknown;
        descriptors: Record<string, { availability(): string }>;
      };
      expect(registry.userRows, capability).toBeUndefined();
      for (const descriptor of Object.values(registry.descriptors)) {
        expect(descriptor.availability(), capability).toBe('hidden');
      }
    }
  });

  test.each(Object.keys(CAPABILITY_SUBJECTS) as Capability[])(
    'every %s vendor has a capability contract subject',
    (capability) => {
      expect(CAPABILITY_SUBJECTS[capability].sort()).toEqual(vendorIds(capability));
    }
  );

  test('every storage, assistant, receipt-reading and import provider runs its capability contract', () => {
    expect([...Object.keys(IN_PROCESS_STORAGE), 's3'].sort()).toEqual(
      Object.keys(STORAGE_PROVIDERS).sort()
    );
    expect(Object.keys(LLM_SUBJECTS).sort()).toEqual(Object.keys(LLM_PROVIDERS).sort());
    expect(Object.keys(VISION_SUBJECTS).sort()).toEqual(Object.keys(VISION_PROVIDERS).sort());
    expect(Object.keys(GEO_SUBJECTS).sort()).toEqual(Object.keys(GEO_PROVIDERS).sort());
    expect(Object.keys(IMPORT_PROVIDERS)).toEqual(IMPORT_FORMATS.map((format) => format.id));
    expect(Object.keys(IMPORT_SUBJECTS).sort()).toEqual(
      IMPORT_FORMATS.map((format) => format.id).sort()
    );
  });
});

describe('a stored config is checked when the provider is resolved', () => {
  const config = CONFIG as { allowFakeStorageProvider: boolean };

  function row(over: Partial<UserProvider>): UserProvider {
    return {
      id: 'p-resolve',
      userId: 'u1',
      domain: 'storage',
      providerType: 'fake',
      credentials: '',
      config: {},
      ...over,
    } as UserProvider;
  }

  test('a storage row whose config breaks the schema fails at resolve, not on first use', async () => {
    const previous = config.allowFakeStorageProvider;
    config.allowFakeStorageProvider = true;
    try {
      const registry = getStorageProviderRegistry();
      await expect(
        registry.createProviderInstance(row({ config: { providerRootPath: 'a/../b' } }))
      ).rejects.toThrow('Path traversal not allowed');
      await registry.createProviderInstance(row({ config: { legacyFolderId: 'kept' } }));
    } finally {
      config.allowFakeStorageProvider = previous;
    }
  });

  test('a model row whose config breaks the schema fails at resolve', async () => {
    const { encrypt } = await import('../../../utils/encryption');
    const modelRow = (cfg: Record<string, unknown>) =>
      row({
        domain: 'llm',
        providerType: 'anthropic',
        credentials: encrypt(JSON.stringify({ apiKey: 'sk-x' }), {
          rowId: 'p-resolve',
          userId: 'u1',
          domain: 'llm',
        }),
        config: cfg,
      });
    await expect(getLlmProvider(modelRow({ model: 'claude', baseUrl: 42 }))).rejects.toThrow();
    await getLlmProvider(modelRow({ model: 'claude', legacy: true }));
  });
});
