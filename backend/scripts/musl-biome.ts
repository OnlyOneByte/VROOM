import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export const MUSL_BIOME_PACKAGE = '@biomejs/cli-linux-arm64-musl';

const EXECUTABLE_BITS = 0o111;

type PackageManifest = {
  version?: string;
  bin?: string | Record<string, string>;
  devDependencies?: Record<string, string>;
};

export class MuslBiomeError extends Error {}

function readManifest(path: string): PackageManifest | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PackageManifest;
  } catch {
    return undefined;
  }
}

function declaredBin(manifest: PackageManifest): string | undefined {
  const { bin } = manifest;
  if (typeof bin === 'string') return bin;
  if (!bin) return undefined;
  const entries = Object.values(bin);
  return bin.biome ?? (entries.length === 1 ? entries[0] : undefined);
}

function executablesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : executablesUnder(path);
    return entry.isFile() && (statSync(path).mode & EXECUTABLE_BITS) !== 0 ? [path] : [];
  });
}

function shippedExecutable(packageDir: string): string | undefined {
  const executables = executablesUnder(packageDir);
  return executables.length === 1 ? relative(packageDir, executables[0] as string) : undefined;
}

export function resolveMuslBiome(backendRoot: string): string {
  const expected = readManifest(join(backendRoot, 'package.json'))?.devDependencies?.[
    MUSL_BIOME_PACKAGE
  ];
  const packageDir = join(backendRoot, 'node_modules', MUSL_BIOME_PACKAGE);
  const manifest = readManifest(join(packageDir, 'package.json'));
  if (!manifest) {
    throw new MuslBiomeError(
      `${MUSL_BIOME_PACKAGE}@${expected ?? 'unknown'} is not installed in ${dirname(packageDir)}; run bun install in backend/`
    );
  }
  const executable = declaredBin(manifest) ?? shippedExecutable(packageDir);
  if (!executable) {
    throw new MuslBiomeError(
      `${MUSL_BIOME_PACKAGE}@${manifest.version ?? 'unknown'} declares no executable in ${packageDir}`
    );
  }
  const binary = resolve(packageDir, executable);
  if (!existsSync(binary)) {
    throw new MuslBiomeError(
      `${MUSL_BIOME_PACKAGE}@${manifest.version ?? 'unknown'} declares ${executable}, which is missing from ${packageDir}`
    );
  }
  return binary;
}

if (import.meta.main) {
  try {
    const binary = resolveMuslBiome(resolve(import.meta.dir, '..'));
    const result = Bun.spawnSync([binary, ...process.argv.slice(2)], {
      stdio: ['inherit', 'inherit', 'inherit'],
    });
    process.exit(result.exitCode ?? 1);
  } catch (error) {
    if (!(error instanceof MuslBiomeError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
