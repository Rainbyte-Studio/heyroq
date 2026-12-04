import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {execSync} from 'child_process';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

interface RootPackageJson {
  name?: string;
  version?: string;
}

function readCanonicalPackageMetadata(): {name: string; version: string} {
  try {
    const pkgPath = path.resolve(__dirname, 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as RootPackageJson;
    return {
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'heyroq',
      version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : '0.0.0-unknown',
    };
  } catch {
    return {name: 'heyroq', version: '0.0.0-unknown'};
  }
}

function resolveGitCommitSha(): string | null {
  const ciCandidates = [
    process.env.GITHUB_SHA,
    process.env.COMMIT_SHA,
    process.env.SHORT_SHA,
    process.env.REVISION_ID,
  ];
  for (const candidate of ciCandidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
        return trimmed.slice(0, 7).toLowerCase();
      }
    }
  }

  try {
    const sha = execSync('git rev-parse --short=7 HEAD', {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7).toLowerCase() : null;
  } catch {
    // Production builds must succeed cleanly when .git metadata is unavailable.
    return null;
  }
}

function resolveBuildDateIso(): string {
  const sourceEpoch = process.env.SOURCE_DATE_EPOCH;
  if (sourceEpoch && /^\d+$/.test(sourceEpoch.trim())) {
    const ms = Number(sourceEpoch.trim()) * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms).toISOString();
    }
  }
  return new Date().toISOString();
}

const GEOGRAPHY_INDEX_ID = 'virtual:geography-catalog';
const GEOGRAPHY_CITIES_PREFIX = 'virtual:geography-cities/';

interface GeographyCatalogFile {
  version: string;
  countries: Array<[string, string]>;
  cities: Array<[string, string, string, string, number, number]>;
}

/**
 * Serves functions/geographyCatalog.json to the browser split by country: the country
 * list ships with the picker and each country's cities load on demand. The server keeps
 * reading the full catalog, so city IDs and geographic verification are unchanged.
 */
function geographyCatalogPlugin(): Plugin {
  const catalogPath = path.resolve(__dirname, 'functions/geographyCatalog.json');
  let cache: { catalog: GeographyCatalogFile; byCountry: Map<string, GeographyCatalogFile['cities']> } | null = null;
  const read = () => {
    if (!cache) {
      const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8')) as GeographyCatalogFile;
      const byCountry = new Map<string, GeographyCatalogFile['cities']>();
      for (const city of catalog.cities) {
        const list = byCountry.get(city[1]) ?? [];
        list.push(city);
        byCountry.set(city[1], list);
      }
      cache = { catalog, byCountry };
    }
    return cache;
  };
  return {
    name: 'heyroq-geography-catalog',
    resolveId(id) {
      if (id === GEOGRAPHY_INDEX_ID || id.startsWith(GEOGRAPHY_CITIES_PREFIX)) return '\0' + id;
      return null;
    },
    load(id) {
      if (!id.startsWith('\0virtual:geography-')) return null;
      this.addWatchFile(catalogPath);
      const { catalog, byCountry } = read();
      if (id === '\0' + GEOGRAPHY_INDEX_ID) {
        const loaders = [...byCountry.keys()]
          .filter(code => /^[A-Z]{2}$/.test(code))
          .map(code => `${JSON.stringify(code)}: () => import(${JSON.stringify(GEOGRAPHY_CITIES_PREFIX + code)})`)
          .join(',\n  ');
        return [
          `export const version = ${JSON.stringify(catalog.version)};`,
          `export const countries = ${JSON.stringify(catalog.countries)};`,
          `const loaders = {\n  ${loaders}\n};`,
          'export function loadCities(code) {',
          '  const load = Object.prototype.hasOwnProperty.call(loaders, code) ? loaders[code] : null;',
          '  return load ? load().then(module => module.default) : Promise.resolve([]);',
          '}',
        ].join('\n');
      }
      const code = id.slice(('\0' + GEOGRAPHY_CITIES_PREFIX).length);
      return `export default ${JSON.stringify(byCountry.get(code) ?? [])};`;
    },
  };
}

/**
 * Stamps the served index.html with the app version and build date, so the release
 * manifest (and anyone with view-source) can tell which version heyroq.com is serving.
 */
function versionMetaPlugin(version: string, buildDate: string): Plugin {
  return {
    name: 'heyroq-version-meta',
    transformIndexHtml() {
      return [
        {tag: 'meta', attrs: {name: 'heyroq-version', content: version}, injectTo: 'head'},
        {tag: 'meta', attrs: {name: 'heyroq-build-date', content: buildDate}, injectTo: 'head'},
      ];
    },
  };
}

const VENDOR_CHUNKS: Array<[string, RegExp]> = [
  ['vendor-react', /\/node_modules\/(react|react-dom|scheduler)\//],
  ['vendor-firebase', /\/node_modules\/(firebase|@firebase\/[^/]+|re2js|idb)\//],
  ['vendor-maps', /\/node_modules\/(@vis\.gl\/react-google-maps|@googlemaps\/[^/]+|supercluster|kdbush|fast-equals)\//],
  ['vendor-motion', /\/node_modules\/(motion|motion-dom|motion-utils|framer-motion)\//],
];

function vendorChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  for (const [name, pattern] of VENDOR_CHUNKS) {
    if (pattern.test(normalized)) return name;
  }
  return undefined;
}

export default defineConfig(({ mode }) => {
  const pkg = readCanonicalPackageMetadata();
  const gitCommitSha = resolveGitCommitSha();
  const buildDate = resolveBuildDateIso();

  return {
    appType: 'spa',
    plugins: [react(), tailwindcss(), geographyCatalogPlugin(), versionMetaPlugin(pkg.version, buildDate)],
    define: {
      __HEYROQ_BROWSER_EMULATOR__: mode === 'browser-emulator',
      __HEYROQ_PACKAGE_NAME__: JSON.stringify(pkg.name),
      __HEYROQ_APP_VERSION__: JSON.stringify(pkg.version),
      __HEYROQ_BUILD_DATE__: JSON.stringify(buildDate),
      __HEYROQ_GIT_COMMIT_SHA__: JSON.stringify(gitCommitSha),
    },
    build: {
      rollupOptions: {
        output: {
          // Third-party code changes far less often than app code. Separate vendor chunks
          // keep their file names (content hashes) stable across app releases, so returning
          // visitors on mobile reuse them from the browser cache instead of downloading again.
          manualChunks: vendorChunk,
          // Per-country city chunks from geographyCatalogPlugin get a readable prefix.
          chunkFileNames: chunk =>
            chunk.facadeModuleId?.startsWith('\0' + GEOGRAPHY_CITIES_PREFIX)
              ? 'assets/geo-[name]-[hash].js'
              : 'assets/[name]-[hash].js',
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
