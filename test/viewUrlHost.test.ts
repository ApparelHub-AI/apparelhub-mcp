import { afterEach, describe, expect, it } from 'vitest';
import { setWebBaseFromApi, viewUrl, webBaseFor } from '../src/util/shape.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

// Platform ai#1666: on the dev stack (hosted dev, or the local dev launcher) every view_url
// pointed at production, where the dev object does not exist.

afterEach(() => setWebBaseFromApi('https://api.apparelhub.ai/agents/v1'));

describe('view_url host follows the API', () => {
  it('maps our two API hosts and keeps production for anything else', () => {
    expect(webBaseFor('https://api.apparelhub.ai/agents/v1')).toBe('https://apparelhub.ai');
    expect(webBaseFor('https://api.dev.apparelhub.ai/agents/v1')).toBe('https://dev.apparelhub.ai');
    expect(webBaseFor('https://API.DEV.apparelhub.ai/agents/v1')).toBe('https://dev.apparelhub.ai');
    expect(webBaseFor('https://evil.example/agents/v1')).toBe('https://apparelhub.ai');
    expect(webBaseFor('not a url')).toBe('https://apparelhub.ai');
    expect(webBaseFor(undefined)).toBe('https://apparelhub.ai');
  });

  it('a server created against the dev API links to the dev UI', () => {
    const config = loadConfig({});
    config.baseUrl = 'https://api.dev.apparelhub.ai/agents/v1';
    createServer(config);
    expect(viewUrl.store('s-1')).toBe('https://dev.apparelhub.ai/stores/s-1');
    expect(viewUrl.order('o-1')).toBe('https://dev.apparelhub.ai/orders/o-1');
  });

  it('the default (production) server links to production', () => {
    createServer(loadConfig({}));
    expect(viewUrl.product('p-1')).toBe('https://apparelhub.ai/merchandise/my-products/p-1');
  });
});
