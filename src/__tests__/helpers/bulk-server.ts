/**
 * An in-memory stand-in for the EUDAMED bulk endpoint, following the developer guide:
 * Range resumes, If-Match (412 when the file changed), If-None-Match (304), no HEAD.
 */
export interface BulkServer {
  fetch: typeof fetch;
  requests: { range: string | null; ifMatch: string | null; ifNoneMatch: string | null }[];
  publish(content: Buffer, etag: string, lastModified?: string): void;
  /** Cut the next full or ranged body off after this many bytes, then error the stream. */
  dropNextAfter(bytes: number): void;
  status: number | null;
}

export function bulkServer(content: Buffer, etag = '"v1"'): BulkServer {
  let file = { content, etag, lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT' };
  const drops: number[] = [];
  const server: BulkServer = {
    requests: [],
    status: null,
    publish(next, nextEtag, lastModified = 'Wed, 09 Dec 2026 05:30:33 GMT') {
      file = { content: next, etag: nextEtag, lastModified };
    },
    dropNextAfter(bytes) {
      drops.push(bytes);
    },
    fetch: async (_input, init) => {
      const headers = new Headers(init?.headers);
      const range = headers.get('range');
      const ifMatch = headers.get('if-match');
      const ifNoneMatch = headers.get('if-none-match');
      server.requests.push({ range, ifMatch, ifNoneMatch });
      if (init?.method && init.method !== 'GET') return new Response(null, { status: 404 });
      if (server.status)
        return new Response('{"message":"unavailable"}', { status: server.status });
      const common = {
        etag: file.etag,
        'last-modified': file.lastModified,
        'accept-ranges': 'bytes',
        'content-type': 'application/gzip',
      };
      if (ifNoneMatch === file.etag) return new Response(null, { status: 304, headers: common });
      if (ifMatch && ifMatch !== file.etag) return new Response(null, { status: 412 });
      let start = 0;
      let end = file.content.length - 1;
      let status = 200;
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range)!;
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
        if (start >= file.content.length)
          return new Response(null, {
            status: 416,
            headers: { 'content-range': `bytes */${file.content.length}` },
          });
        status = 206;
      }
      const body = file.content.subarray(start, end + 1);
      const drop = drops.shift();
      // Erroring a web stream discards queued chunks, so fail only on the read after delivery,
      // as a dropped connection does.
      let delivered = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (delivered) return controller.error(new TypeError('terminated'));
          delivered = true;
          controller.enqueue(new Uint8Array(drop === undefined ? body : body.subarray(0, drop)));
          if (drop === undefined) controller.close();
        },
      });
      return new Response(stream, {
        status,
        headers: {
          ...common,
          'content-length': String(body.length),
          ...(status === 206
            ? { 'content-range': `bytes ${start}-${end}/${file.content.length}` }
            : {}),
        },
      });
    },
  };
  return server;
}
