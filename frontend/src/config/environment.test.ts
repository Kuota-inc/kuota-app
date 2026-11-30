import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEnvName } from './environment.ts';

test('solo "staging" activa el entorno de pruebas; cualquier otra cosa es producción', () => {
  assert.equal(parseEnvName('staging'), 'staging');
  assert.equal(parseEnvName('production'), 'production');
  assert.equal(parseEnvName(undefined), 'production');
  assert.equal(parseEnvName('Staging '), 'production');
});
