import { expect } from 'bun:test';
import { relative } from 'node:path';
import { ratchet } from '../test-helpers/debt-ratchet';
import { BACKEND_ROOT, filesImporting, liveSourceTexts } from './module-imports';

const GOOGLEAPIS_BUNDLE = /^googleapis(?:\/|$)/;

const googleapis = (quote: string) => `${quote}googleapis${quote}`;
const buildInternal = (quote: string) => `${quote}googleapis/build/src/apis/drive${quote}`;

const IMPORTING_PROBES = [
  `import { google } from ${googleapis("'")};`,
  `import { google, type sheets_v4 } from ${googleapis('"')};`,
  `import type { drive_v3 } from ${googleapis("'")};`,
  `import { drive } from ${buildInternal("'")};`,
  `export { google } from ${googleapis("'")};`,
  `export * from ${googleapis("'")};`,
  `import ${googleapis("'")};`,
  `const { google } = require(${googleapis("'")});`,
  `const { google } = (require)(${googleapis("'")});`,
  `const { google } = ((require as NodeRequire))(${googleapis("'")});`,
  `const { google } = require?.(${googleapis("'")});`,
  `const { google } = module.require(${googleapis("'")});`,
  `const { google } = import.meta.require(${googleapis("'")});`,
  `const { google } = await import(${googleapis('`')});`,
  `export const load = () => import((${googleapis("'")} as const));`,
  `type Drive = import(${googleapis("'")}).drive_v3.Drive;`,
  `import googleapis = require(${googleapis('"')});`,
  `declare module ${googleapis("'")} {}`,
];

const NOT_IMPORTING_PROBES = [
  "import { drive, type drive_v3 } from '@googleapis/drive';",
  "import { sheets, type sheets_v4 } from '@googleapis/sheets';",
  "import { OAuth2Client } from 'google-auth-library';",
  "import type { GaxiosPromise } from 'googleapis-common';",
  `// import { google } from ${googleapis("'")}`,
  `/* import { google } from ${googleapis("'")} */ export const x = 1;`,
  `const hint = "import { google } from 'googleapis'";`,
  "const url = 'https://www.googleapis.com/upload/drive/v3/files';",
  `const path = require.resolve(${googleapis("'")});`,
  `const { google } = loader.require(${googleapis("'")});`,
];

function probeSources(): Record<string, string> {
  const sources: Record<string, string> = {};
  IMPORTING_PROBES.forEach((source, i) => {
    sources[`importing-${i}.ts`] = source;
  });
  NOT_IMPORTING_PROBES.forEach((source, i) => {
    sources[`not-importing-${i}.ts`] = source;
  });
  return sources;
}

const liveSources = liveSourceTexts(BACKEND_ROOT);
const liveImporters = await filesImporting(liveSources, GOOGLEAPIS_BUNDLE);
const probeImporters = new Set(await filesImporting(probeSources(), GOOGLEAPIS_BUNDLE));

ratchet({
  name: 'No backend source file imports the googleapis bundle',
  tolerated: [],
  guidance:
    'The googleapis entry loads every Google API and adds about 30 MB to the backend bundle. ' +
    'Import the Drive client and its types from @googleapis/drive, the Sheets client from ' +
    '@googleapis/sheets, and OAuth2Client from google-auth-library. Files importing googleapis:',
  scan: () => liveImporters,
  probe: () => {
    IMPORTING_PROBES.forEach((source, i) => {
      expect(probeImporters.has(`importing-${i}.ts`), source).toBe(true);
    });
    NOT_IMPORTING_PROBES.forEach((source, i) => {
      expect(probeImporters.has(`not-importing-${i}.ts`), source).toBe(false);
    });
    const scanned = Object.keys(liveSources);
    expect(scanned).toContain(relative(BACKEND_ROOT, import.meta.path));
    expect(scanned).toContain('src/api/providers/services/google-drive-service.ts');
    expect(scanned).toContain('scripts/musl-biome.ts');
    expect(scanned).toContain('drizzle.config.ts');
    expect(scanned).toContain('drizzle.pg.config.ts');
    expect(scanned.filter((file) => file.split('/').includes('node_modules'))).toEqual([]);
  },
});
