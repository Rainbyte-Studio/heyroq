/// <reference types="vite/client" />

declare const __HEYROQ_PACKAGE_NAME__: string | undefined;
declare const __HEYROQ_APP_VERSION__: string | undefined;
declare const __HEYROQ_BUILD_DATE__: string | undefined;
declare const __HEYROQ_GIT_COMMIT_SHA__: string | null | undefined;
declare const __HEYROQ_BROWSER_EMULATOR__: boolean;

interface ImportMetaEnv {
  readonly VITE_GOOGLE_MAPS_API_KEY?: string;
  readonly VITE_GOOGLE_MAPS_PREVIEW_API_KEY?: string;
  readonly VITE_DEMO_MODE?: string;
  readonly VITE_GEOGRAPHY_V11_AVAILABLE?: string;
  readonly VITE_MESSAGING_ENABLED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Geography catalog split per country at build time (see geographyCatalogPlugin in vite.config.ts). */
declare module 'virtual:geography-catalog' {
  /** [id, countryCode, name, region, latitude, longitude] */
  export type GeographyCity = [string, string, string, string, number, number];
  export const version: string;
  /** [countryCode, countryName] */
  export const countries: Array<[string, string]>;
  export function loadCities(countryCode: string): Promise<GeographyCity[]>;
}
