import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { loginPerch, refreshPerchToken } from './src/auth.ts';
import { appUrl } from './src/config.ts';
import { streamPerch } from './src/stream.ts';

export default function (pi: ExtensionAPI) {
  pi.registerProvider('perch', {
    name: 'Perch AI',
    baseUrl: appUrl(),
    api: 'perch-api',
    streamSimple: streamPerch,
    models: [
      {
        id: 'perch-standard',
        name: 'Perch Standard',
        api: 'perch-api',
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 16_384,
      },
    ],
    oauth: {
      name: 'Perch AI',
      login: loginPerch,
      refreshToken: refreshPerchToken,
      getApiKey: (credentials) => credentials.access,
    },
  });
}
