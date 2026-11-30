// Entorno al que apunta esta compilación. Un APK de pruebas debe distinguirse a simple vista del de producción:
// se define con VITE_ENV_NAME al compilar (production por defecto).
export type EnvName = 'production' | 'staging';

export function parseEnvName(raw: unknown): EnvName {
  return raw === 'staging' ? 'staging' : 'production';
}

export const ENV_NAME: EnvName = parseEnvName(import.meta.env?.VITE_ENV_NAME);
export const isStaging = ENV_NAME === 'staging';
