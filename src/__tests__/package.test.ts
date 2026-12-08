import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../version.js';
import { workflows } from '../guides.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { EudamedClient } from '../client.js';
import { readConfig } from '../config.js';
import { createServer } from '../server.js';
describe('package contract', () => {
  it('keeps manifest, lockfile and server versions synchronized', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    expect(pkg.version).toBe(VERSION);
    expect(lock.version).toBe(VERSION);
    expect(lock.packages[''].version).toBe(VERSION);
    const manifest = JSON.parse(readFileSync('server.json', 'utf8'));
    expect(manifest.name).toBe(pkg.mcpName);
    expect(manifest.version).toBe(VERSION);
    expect(manifest.packages[0].version).toBe(VERSION);
    expect(manifest.packages[0].identifier).toBe(pkg.name);
    expect(manifest.description.length).toBeLessThanOrEqual(100);
    expect(pkg.bin['mcp-eudamed']).toBe('dist/cli.js');
    expect(pkg.exports['.'].default).toBe('./dist/index.js');
  });
  it('documents every prompt and every registered tool in the shipped usage references', async () => {
    const server = createServer(new EudamedClient(readConfig({ EUDAMED_AUTO_SYNC: 'false' })));
    const client = new Client({ name: 'package-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    await client.close();
    expect(tools).toHaveLength(7);
    for (const file of ['README.md', 'llms.txt']) {
      const text = readFileSync(file, 'utf8');
      for (const name of Object.keys(workflows)) expect(text).toContain(name);
      for (const tool of tools) expect(text).toContain(tool);
    }
  });
  it('states the tool count the server registers and no stale one', () => {
    const readme = readFileSync('README.md', 'utf8');
    const llms = readFileSync('llms.txt', 'utf8');
    expect(readme).toContain('**7 tools ·');
    expect(readme).not.toMatch(/\*\*6 tools|Six tools/);
    expect(llms).toContain('Seven tools');
    expect(llms).not.toContain('Six tools');
  });
  it('keeps the removed per-device endpoint out of the shipped references', () => {
    for (const file of ['README.md', 'llms.txt', 'docs/api-contract.md', 'docs/coverage.md']) {
      const text = readFileSync(file, 'utf8');
      expect(text).not.toContain('Data not found');
      expect(text).not.toMatch(/GETs to `\/udi`|`\/udi`\s*\|/);
    }
  });
});
