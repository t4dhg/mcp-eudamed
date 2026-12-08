// Synthetic upstream boundary for autonomous MCP-client evaluation; never used by the CLI.
// Serves a tiny synthetic daily device file and actor records, builds the local snapshot before
// the server starts, and appends every upstream request and every local device search to
// EUDAMED_EVAL_TRACE.
import { appendFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, EudamedClient, readConfig } from '../dist/index.js';
const actor = {
  ACTOR_ID: 'US-MF-000000001',
  NAME: 'Example Medical Ltd',
  ACTOR_TYPE: 'Manufacturer',
  ACT_COUNTRY_ISO2_CODE: 'US',
};
const devices = [
  {
    ID: 1,
    PRIMARY_DI: '00012345678905',
    BASIC_UDI: 'BASIC-1',
    TRADE_NAME: 'Example Device',
    MEDICAL_PURPOSE: 'Intended to image skin lesions',
    MF_SRN: actor.ACTOR_ID,
    MF_NAME: actor.NAME,
  },
  {
    ID: 2,
    PRIMARY_DI: 'D-Other8U',
    BASIC_UDI: 'BASIC-2',
    TRADE_NAME: 'Other Device',
    MF_SRN: actor.ACTOR_ID,
    MF_NAME: actor.NAME,
  },
];
const file = gzipSync(devices.map((d) => JSON.stringify(d)).join('\n') + '\n');
const headers = { etag: '"eval-1"', 'last-modified': 'Tue, 08 Dec 2026 05:30:33 GMT' };
function bulk(range) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
  if (!match)
    return new Response(file, {
      headers: { ...headers, 'content-length': String(file.length) },
    });
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : file.length - 1;
  return new Response(file.subarray(start, end + 1), {
    status: 206,
    headers: { ...headers, 'content-range': `bytes ${start}-${end}/${file.length}` },
  });
}
const dataDir = mkdtempSync(join(tmpdir(), 'eudamed-eval-'));
process.once('exit', () => rmSync(dataDir, { recursive: true, force: true }));
const api = new EudamedClient(
  {
    ...readConfig({ EUDAMED_DATA_DIR: join(dataDir, 'data'), EUDAMED_MIN_RECORDS: '1' }),
    maxRetries: 0,
  },
  {
    fetch: async (input, init) => {
      const u = new URL(String(input));
      const range = new Headers(init?.headers).get('range');
      await appendFile(
        process.env.EUDAMED_EVAL_TRACE,
        JSON.stringify({ path: u.pathname, query: Object.fromEntries(u.searchParams), range }) +
          '\n',
      );
      if (u.pathname.includes('eudamed-udi-full')) return bulk(range);
      let value = [];
      if (u.pathname.endsWith('/actors')) {
        if (
          u.searchParams.get('NAME') === 'Example Medical Ltd' ||
          u.searchParams.get('ACTOR_ID') === actor.ACTOR_ID
        )
          value = [actor];
        if (u.searchParams.get('NAME') === 'Ambiguous Medical')
          value = [
            { ...actor, NAME: 'Ambiguous Medical' },
            {
              ...actor,
              NAME: 'Ambiguous Medical',
              ACTOR_ID: 'DE-MF-000000002',
              ACT_COUNTRY_ISO2_CODE: 'DE',
            },
          ];
      }
      return new Response(JSON.stringify({ value }));
    },
  },
);
await api.dataset.sync();
// Device searches no longer reach the network, so record them here to show which tools ran.
const searchDevices = api.devices.bind(api);
api.devices = async (input, options) => {
  await appendFile(process.env.EUDAMED_EVAL_TRACE, JSON.stringify({ local: input }) + '\n');
  return searchDevices(input, options);
};
await createServer(api).connect(new StdioServerTransport());
