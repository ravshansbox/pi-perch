import assert from 'node:assert/strict';
import { test } from 'node:test';

import extension from '../index.ts';

test('extension registers the Perch provider with login and model', () => {
  let providerId = '';
  let providerConfig: Record<string, any> = {};
  const pi = {
    registerProvider: (id: string, config: Record<string, unknown>) => {
      providerId = id;
      providerConfig = config as Record<string, any>;
    },
  };
  extension(pi as any);

  assert.equal(providerId, 'perch');
  assert.equal(providerConfig['name'], 'Perch AI');
  assert.equal(providerConfig['baseUrl'], 'https://app.perchai.app');
  assert.equal(providerConfig['oauth']['name'], 'Perch AI');
  assert.equal(typeof providerConfig['oauth']['login'], 'function');
  assert.equal(typeof providerConfig['oauth']['refreshToken'], 'function');
  assert.equal(providerConfig['oauth']['getApiKey']({ access: 'token' }), 'token');
  assert.deepEqual(
    providerConfig['models'].map((model: { id: string }) => model.id),
    ['perch-standard'],
  );
});
