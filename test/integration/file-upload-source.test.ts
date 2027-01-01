import '../lib/env-loader.ts';
import { ProtocolError } from '@mcp-z/server';
import assert from 'assert';
import { promises as fs } from 'fs';
import http, { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import https from 'https';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import zlib from 'zlib';
import createFileUpload from '../../src/mcp/tools/file-upload.ts';
import { createExtra } from '../lib/create-extra.ts';
import { listenOnFreePort } from '../lib/listen-on-free-port.ts';

// file-upload through its handler, against real servers on loopback: one stands in for the link's host, one for Google's upload endpoint.
// Nothing here changes the code under test. The Google client reaches Google through node-fetch, which calls https.request, so that one
// call is redirected while a test runs. The behaviours run over stdio, where a link on this machine is allowed; over HTTP the refusals are checked.

const WAIT_MS = 10_000;

interface GoogleUploads {
  started: number;
  /** request bodies that ended cleanly, i.e. files Drive would have stored */
  completed: number;
  /** requests the client gave up on before the body ended */
  abandoned: number;
  bytes: number;
  /** everything the client sent, to check what was stored */
  received: Buffer[];
}

async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const PLAIN = 'name,total\nalice,10\nbob,20\n'.repeat(50);

function encodeAs(encoding: string, text: string): Buffer {
  const data = Buffer.from(text);
  const one = (name: string, input: Buffer): Buffer => {
    if (name === 'gzip' || name === 'x-gzip') return zlib.gzipSync(input);
    if (name === 'deflate') return zlib.deflateSync(input);
    if (name === 'br') return zlib.brotliCompressSync(input);
    return input;
  };
  // several encodings in one header are applied in the order listed
  return encoding.split(',').reduce<Buffer>((input, name) => one(name.trim(), input), data);
}

class Stuck extends Error {}

/** The call's outcome, or Stuck when it neither answers nor fails within WAIT_MS (which is what a stalled upload looks like). */
async function settle<T>(call: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Stuck(`no answer within ${WAIT_MS} ms`)), WAIT_MS);
  });
  try {
    return { value: await Promise.race([call, stuck]) };
  } catch (error) {
    return { error };
  } finally {
    clearTimeout(timer);
  }
}

function assertToolError(outcome: { value: unknown } | { error: unknown }): void {
  assert.ok('error' in outcome, 'the upload must not succeed');
  assert.ok(!(outcome.error instanceof Stuck), `the tool must fail, not wait: ${String(outcome.error)}`);
  assert.ok(outcome.error instanceof ProtocolError, `expected a tool error, got ${String(outcome.error)}`);
}

describe('file-upload sources (tool level)', () => {
  const servers: Server[] = [];
  let googlePort = 0;
  let uploads: GoogleUploads;
  let googleMode: 'store' | 'reject';
  let sourcePort = 0;
  /** connections the source server saw closed before it finished sending */
  let sourceClosed: number;
  /** requests the link server has received, by path */
  let sourceRequests: Record<string, number>;
  let restoreRequest: (() => void) | undefined;

  before(async () => {
    const google = createServer((req: IncomingMessage, res: ServerResponse) => {
      uploads.started++;
      if (googleMode === 'reject') {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { code: 500, message: 'backend error' } }));
        return;
      }
      let ended = false;
      req.on('data', (chunk: Buffer) => {
        uploads.bytes += chunk.length;
        uploads.received.push(chunk);
      });
      req.on('end', () => {
        ended = true;
        uploads.completed++;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'file-1', name: 'x.txt', mimeType: 'text/plain' }));
      });
      req.on('close', () => {
        if (!ended) uploads.abandoned++;
      });
    });
    servers.push(google);
    googlePort = (await listenOnFreePort(google, '127.0.0.1')).port;

    const source = createServer((req, res) => {
      sourceRequests[req.url ?? ''] = (sourceRequests[req.url ?? ''] ?? 0) + 1;
      const finishedSending = () => res.writableFinished;
      res.on('close', () => {
        if (!finishedSending()) sourceClosed++;
      });
      if (req.url === '/ok/x.txt') {
        res.setHeader('content-type', 'text/plain');
        res.end('hello world');
      } else if (req.url === '/drop/x.txt') {
        // promises 1000 bytes, sends 100, then the connection goes away
        res.setHeader('content-length', '1000');
        res.write(Buffer.alloc(100, 97));
        setTimeout(() => res.socket?.destroy(), 50);
      } else if (req.url?.startsWith('/encoded/')) {
        // /encoded/<Content-Encoding>/<how>/x.txt: the text compressed as named; how = ok | garbage | cut | drop
        const [, , encoding = '', how = 'ok'] = decodeURIComponent(req.url).split('/');
        const compressed = encodeAs(encoding, PLAIN);
        res.setHeader('content-encoding', encoding);
        res.setHeader('content-type', 'text/plain');
        if (how === 'garbage') res.end(Buffer.from('this is not compressed data at all'));
        else if (how === 'cut') res.end(compressed.subarray(0, Math.max(4, compressed.length - 8)));
        else if (how === 'drop') {
          res.setHeader('content-length', String(compressed.length + 500));
          res.write(compressed);
          setTimeout(() => res.socket?.destroy(), 50);
        } else {
          res.setHeader('content-length', String(compressed.length));
          res.end(compressed);
        }
      } else if (req.url === '/gzip-endless/x.txt') {
        // a compressed body that keeps coming
        res.setHeader('content-encoding', 'gzip');
        const gzip = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
        gzip.pipe(res);
        const timer = setInterval(() => gzip.write(Buffer.from(Math.random().toString(36).repeat(2000))), 10);
        res.on('close', () => {
          clearInterval(timer);
          gzip.destroy();
        });
      } else if (req.url === '/silent/x.txt') {
        // accepts the request and never answers
      } else if (req.url === '/404flood/x.txt') {
        // an error page that never ends
        res.statusCode = 404;
        const timer = setInterval(() => res.write(Buffer.alloc(16 * 1024, 97)), 10);
        res.on('close', () => clearInterval(timer));
      } else if (req.url === '/endless/x.txt') {
        res.setHeader('content-type', 'text/plain');
        const timer = setInterval(() => res.write(Buffer.alloc(16 * 1024, 97)), 10);
        res.on('close', () => clearInterval(timer));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    servers.push(source);
    sourcePort = (await listenOnFreePort(source, '127.0.0.1')).port;
  });

  after(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  beforeEach(async () => {
    uploads = { started: 0, completed: 0, abandoned: 0, bytes: 0, received: [] };
    googleMode = 'store';
    sourceClosed = 0;
    sourceRequests = {};

    // Google: https://www.googleapis.com/... becomes http://127.0.0.1:<port>/...
    const realRequest = https.request;
    (https as unknown as { request: unknown }).request = (input: unknown, ...rest: unknown[]) => {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : undefined;
      if (!url || !url.hostname.endsWith('googleapis.com')) return (realRequest as (...args: unknown[]) => unknown)(input, ...rest);
      const [options, callback] = typeof rest[0] === 'function' ? [{}, rest[0]] : [(rest[0] ?? {}) as Record<string, unknown>, rest[1]];
      const { agent: _agent, protocol: _protocol, port: _port, host: _host, hostname: _hostname, ...kept } = options;
      return http.request(`http://127.0.0.1:${googlePort}${url.pathname}${url.search}`, kept, callback as never);
    };
    restoreRequest = () => {
      (https as unknown as { request: unknown }).request = realRequest;
    };
  });

  afterEach(() => {
    restoreRequest?.();
  });

  function call(transport: 'stdio' | 'http', path: string, signal?: AbortSignal) {
    const extra = createExtra(transport) as unknown as Record<string, unknown>;
    extra.authContext = { auth: { getAccessToken: async () => 'test-token' }, accountId: 'test-account' };
    if (signal) extra.mcpReq = { signal };
    return createFileUpload().handler({ sourceUri: path.includes('://') ? path : `http://127.0.0.1:${sourcePort}${path}` }, extra as never);
  }

  // The transport decides what the tool may reach: stdio is the machine's owner, anything else is not (the server's own tests cover every source case).
  // Over HTTP the address filter cannot be lifted, so a link on this machine is refused: the behaviours below run over stdio.
  describe('over HTTP', () => {
    it('refuses a local path without touching Google, whether or not the file exists', async () => {
      const messages: string[] = [];
      for (const uri of ['file:///etc/hosts', 'file:///nonexistent/x.txt']) {
        const outcome = await settle(call('http', uri));
        assertToolError(outcome);
        messages.push((outcome as { error: Error }).error.message);
      }
      assert.match(messages[0] ?? '', /file:\/\/ sources are not accepted/);
      assert.strictEqual(messages[0], messages[1], 'the answer must not reveal whether the file exists');
      assert.strictEqual(uploads.started, 0);
    });

    it('refuses a link on this machine and a private address, and the link server receives nothing', async () => {
      const outcome = await settle(call('http', '/ok/x.txt'));
      assertToolError(outcome);
      assert.match((outcome as { error: Error }).error.message, /not a public one/);
      assert.strictEqual(sourceRequests['/ok/x.txt'], undefined, 'the link server must receive no request');
      for (const address of ['10.0.0.5', '169.254.169.254', '[::1]']) {
        const refused = await settle(call('http', `http://${address}/x.txt`));
        assertToolError(refused);
        assert.match((refused as { error: Error }).error.message, /not a public one/, address);
      }
      assert.strictEqual(uploads.started, 0);
    });

    it('treats a missing transport as HTTP', async () => {
      const extra = createExtra('http') as unknown as Record<string, unknown>;
      extra.storageContext = {};
      extra.authContext = { auth: { getAccessToken: async () => 'test-token' }, accountId: 'test-account' };
      const outcome = await settle(createFileUpload().handler({ sourceUri: 'file:///etc/hosts' }, extra as never));
      assertToolError(outcome);
    });
  });

  describe('over stdio', () => {
    it('opens a local file', async () => {
      const path = resolve('.tmp', `file-upload-source-${process.pid}.txt`);
      await fs.mkdir(resolve('.tmp'), { recursive: true });
      await fs.writeFile(path, 'local file content');
      try {
        const outcome = await settle(call('stdio', pathToFileURL(path).href));
        assert.ok('value' in outcome, String('error' in outcome && outcome.error));
        assert.strictEqual(uploads.completed, 1);
        assert.ok(Buffer.concat(uploads.received).includes('local file content'));
      } finally {
        await fs.rm(path, { force: true });
      }
    });

    it('uploads a link and reports the file', async () => {
      const outcome = await settle(call('stdio', '/ok/x.txt'));
      assert.ok('value' in outcome, String('error' in outcome && outcome.error));
      const result = (outcome.value.structuredContent as { result: { type: string; id: string } }).result;
      assert.strictEqual(result.type, 'success');
      assert.strictEqual(result.id, 'file-1');
      assert.strictEqual(uploads.completed, 1);
    });

    it('fails promptly when the link drops mid-download, leaves the server running and stores nothing', async () => {
      const outcome = await settle(call('stdio', '/drop/x.txt'));
      assertToolError(outcome);
      // the request to Google is given up, not left to stall until Google's own timeout
      await until('the upload request to be abandoned', () => uploads.abandoned === 1);
      assert.strictEqual(uploads.completed, 0, 'a partial file must not be stored');
      // still serving: the next call works
      const next = await settle(call('stdio', '/ok/x.txt'));
      assert.ok('value' in next);
    });

    it('stops downloading when the caller cancels', async () => {
      const controller = new AbortController();
      const pending = settle(call('stdio', '/endless/x.txt', controller.signal));
      await until('the upload to start', () => uploads.bytes > 64 * 1024);
      controller.abort();
      assertToolError(await pending);
      await until('the download to stop', () => sourceClosed === 1);
      assert.strictEqual(uploads.completed, 0);
    });

    for (const encoding of ['gzip', 'x-gzip', 'deflate', 'br']) {
      it(`stores a link served with Content-Encoding ${encoding} decoded`, async () => {
        const outcome = await settle(call('stdio', `/encoded/${encodeURIComponent(encoding)}/ok/x.txt`));
        assert.ok('value' in outcome, String('error' in outcome && outcome.error));
        assert.strictEqual(uploads.completed, 1);
        assert.ok(Buffer.concat(uploads.received).includes(Buffer.from(PLAIN)), 'the stored bytes must be the decoded text');
      });
    }

    it('fails, and stores nothing, for data that is not what Content-Encoding says', async () => {
      for (const how of ['garbage', 'cut']) {
        uploads = { started: 0, completed: 0, abandoned: 0, bytes: 0, received: [] };
        assertToolError(await settle(call('stdio', `/encoded/gzip/${how}/x.txt`)));
        await until('no upload left open', () => uploads.abandoned === uploads.started);
        assert.strictEqual(uploads.completed, 0, how);
      }
      for (const encoding of ['br', 'deflate']) {
        uploads = { started: 0, completed: 0, abandoned: 0, bytes: 0, received: [] };
        assertToolError(await settle(call('stdio', `/encoded/${encoding}/cut/x.txt`)));
        await until('no upload left open', () => uploads.abandoned === uploads.started);
        assert.strictEqual(uploads.completed, 0, encoding);
      }
    });

    it('fails with a clear message on an encoding it cannot decode, before uploading', async () => {
      for (const encoding of ['compress', 'gzip, br']) {
        const outcome = await settle(call('stdio', `/encoded/${encodeURIComponent(encoding)}/ok/x.txt`));
        assertToolError(outcome);
        assert.match(String((outcome as { error: Error }).error.message), new RegExp(`Content-Encoding "${encoding}"`));
        assert.strictEqual(uploads.started, 0);
      }
    });

    it('fails promptly when a compressed link drops mid-download', async () => {
      assertToolError(await settle(call('stdio', '/encoded/gzip/drop/x.txt')));
      await until('no upload left open', () => uploads.abandoned === uploads.started);
      assert.strictEqual(uploads.completed, 0);
    });

    it('stops downloading a compressed link when the caller cancels', async () => {
      const controller = new AbortController();
      const pending = settle(call('stdio', '/gzip-endless/x.txt', controller.signal));
      await until('the upload to start', () => uploads.bytes > 16 * 1024);
      controller.abort();
      assertToolError(await pending);
      await until('the download to stop', () => sourceClosed === 1);
      assert.strictEqual(uploads.completed, 0);
    });

    it('stops when the caller cancels before the link has answered', async () => {
      const controller = new AbortController();
      const pending = settle(call('stdio', '/silent/x.txt', controller.signal));
      await until('the link to receive the request', () => sourceRequests['/silent/x.txt'] === 1);
      controller.abort();
      assertToolError(await pending);
      await until('the connection to close', () => sourceClosed === 1);
      assert.strictEqual(uploads.started, 0);
    });

    it('stops downloading an error page that never ends', async () => {
      assertToolError(await settle(call('stdio', '/404flood/x.txt')));
      await until('the connection to close', () => sourceClosed === 1);
    });

    it('stops downloading when the upload fails', async () => {
      googleMode = 'reject';
      assertToolError(await settle(call('stdio', '/endless/x.txt')));
      await until('the download to stop', () => sourceClosed === 1);
    });
  });
});
