#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { EudamedClient } from './client.js';
import { createServer } from './server.js';
import { errorMessage } from './errors.js';
import { runSync } from './sync-command.js';
try {
  const api = new EudamedClient();
  if (process.argv[2] === 'sync') {
    // Foreground update; Ctrl+C stops it and the partial download resumes next time.
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    // Exit explicitly: a stopped connection can otherwise hold the process open until it times out.
    process.exit(await runSync(api, process.stderr, { signal: controller.signal }));
  } else {
    await createServer(api).connect(new StdioServerTransport());
    // When the client disconnects, stop any background download (it resumes on the next run)
    // and exit. An aborted connection can otherwise hold the process open until its own timeout.
    process.stdin.once('end', () => {
      setTimeout(() => process.exit(0), 3000).unref();
      void api.dataset.close().finally(() => process.exit(0));
    });
  }
} catch (error) {
  process.stderr.write(`mcp-eudamed: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}
