import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { baseUrl, DEV_BASE_URL } from '../src/mcp/base-url.js';
import { mcpUrl } from '../src/mcp/mcp.controller.js';

const saved = process.env.PUBLIC_BASE_URL;
afterEach(() => { if (saved === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = saved; });

describe('the public address the sign-in names as its issuer', () => {
  it('is PUBLIC_BASE_URL when set, and the local development address when not, never the production server', () => {
    process.env.PUBLIC_BASE_URL = 'https://hotel.example/'; expect(baseUrl()).toBe('https://hotel.example'); expect(mcpUrl()).toBe('https://hotel.example/v1/mcp');
    delete process.env.PUBLIC_BASE_URL; expect(baseUrl()).toBe(DEV_BASE_URL); expect(mcpUrl()).toBe(`${DEV_BASE_URL}/v1/mcp`);
    process.env.PUBLIC_BASE_URL = '  '; expect(baseUrl()).toBe(DEV_BASE_URL);
  });

  it('must be set to start in production with MCP on', () => {
    const env = { DATABASE_URL_APP: 'postgres://x', NODE_ENV: 'production', MCP_ENABLED: '1' };
    expect(() => loadConfig(env)).toThrow(/PUBLIC_BASE_URL/);
    expect(loadConfig({ ...env, PUBLIC_BASE_URL: 'https://hotel.example' }).role).toBe('all');
    expect(loadConfig({ ...env, MCP_ENABLED: '0' }).role).toBe('all');                     // MCP off: not needed
    expect(loadConfig({ ...env, NODE_ENV: 'development' }).role).toBe('all');
  });
});
