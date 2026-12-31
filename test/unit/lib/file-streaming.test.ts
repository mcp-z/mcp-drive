import '../../lib/env-loader.ts';
import assert from 'assert';
import { promises as fs } from 'fs';
import { safeRmSync } from 'fs-remove-compat';
import { createServer, type Server } from 'http';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { getFileReadStream, sourceTransport } from '../../../src/lib/file-streaming.ts';
import { listenOnFreePort } from '../../lib/listen-on-free-port.ts';

async function read(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf-8');
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

/** A real HTTP server that counts every request it receives. */
async function countingServer(host: string): Promise<{ server: Server; port: number; requests: () => number }> {
  let count = 0;
  const server = createServer((_req, res) => {
    count++;
    res.end('internal secret');
  });
  const { port } = await listenOnFreePort(server, host);
  return { server, port, requests: () => count };
}

describe('file-streaming', () => {
  const scratch = resolve('.tmp', `file-streaming-${process.pid}`);

  before(() => fs.mkdir(scratch, { recursive: true }));
  after(() => safeRmSync(scratch, { recursive: true, force: true }));

  describe('sourceTransport', () => {
    it('reads stdio from the storage context', () => {
      assert.equal(sourceTransport({ storageContext: { transport: { type: 'stdio' } } }), 'stdio');
    });

    it('treats http, a missing transport and a missing storage context as HTTP', () => {
      assert.equal(sourceTransport({ storageContext: { transport: { type: 'http' } } }), 'http');
      assert.equal(sourceTransport({ storageContext: {} }), 'http');
      assert.equal(sourceTransport({}), 'http');
    });
  });

  describe('over HTTP', () => {
    it('refuses file:// the same way whether or not the file exists', async () => {
      const existing = join(scratch, 'present.txt');
      await fs.writeFile(existing, 'present');
      const refusals: string[] = [];
      for (const uri of [`file://${existing}`, `file://${join(scratch, 'absent.txt')}`]) {
        await assert.rejects(getFileReadStream(uri, 'http'), (error: Error) => {
          refusals.push(error.message);
          return true;
        });
      }
      assert.equal(refusals[0], refusals[1], 'the answer must not reveal whether the file exists');
      assert.ok(refusals[0]?.includes('http(s) link to a public address'), refusals[0]);
      assert.ok(refusals[0]?.includes('stdio'), refusals[0]);
      assert.ok(!refusals[0]?.includes(scratch), 'the answer must not echo the path');
    });

    for (const host of ['127.0.0.1', 'localhost']) {
      it(`refuses http://${host} (a name that resolves to loopback, or the literal) and the server receives no request`, async () => {
        const internal = await countingServer('127.0.0.1');
        try {
          await assert.rejects(getFileReadStream(`http://${host}:${internal.port}/secret.txt`, 'http'), /not a public one/);
          assert.equal(internal.requests(), 0, 'the internal server must receive zero requests');
        } finally {
          await closeServer(internal.server);
        }
      });
    }

    it('refuses private, link-local and metadata addresses without naming the address', async () => {
      for (const address of ['10.0.0.5', '192.168.1.1', '172.16.0.9', '169.254.169.254', '0.0.0.0', '[::1]', '[fd00::1]', '[::ffff:127.0.0.1]']) {
        await assert.rejects(getFileReadStream(`http://${address}/latest/meta-data/`, 'http'), (error: Error) => {
          assert.ok(/not a public one/.test(error.message), `${address}: ${error.message}`);
          assert.ok(!/DNS lookup/.test(error.message), `${address}: ${error.message}`);
          return true;
        });
      }
    });

    it('rejects other schemes', async () => {
      await assert.rejects(getFileReadStream('ftp://example.com/file.txt', 'http'), /Invalid file URI/);
    });
  });

  describe('over stdio', () => {
    it('opens a file:// path', async () => {
      const path = join(scratch, 'plain.txt');
      await fs.writeFile(path, 'plain content');
      const source = await getFileReadStream(`file://${path}`, 'stdio');
      assert.equal(source.fileName, 'plain.txt');
      assert.equal(source.size, 13);
      assert.equal(await read(source.stream), 'plain content');
    });

    it('opens a relative file:// path', async () => {
      const path = join(scratch, 'relative.txt');
      await fs.writeFile(path, 'relative content');
      const source = await getFileReadStream(`file://${join('.tmp', `file-streaming-${process.pid}`, 'relative.txt')}`, 'stdio');
      assert.equal(await read(source.stream), 'relative content');
    });

    it('opens a standard file URL built from a path', async () => {
      const path = join(scratch, 'café 100% #1.txt');
      await fs.writeFile(path, 'standard');
      const source = await getFileReadStream(pathToFileURL(path).href, 'stdio');
      assert.equal(source.fileName, 'café 100% #1.txt');
      assert.equal(await read(source.stream), 'standard');
    });

    it('opens paths with percent-encoded and Unicode characters', async () => {
      const spaced = join(scratch, 'with space.txt');
      const accented = join(scratch, 'café 日本.txt');
      await fs.writeFile(spaced, 'spaced');
      await fs.writeFile(accented, 'accented');
      const encodedSpaced = await getFileReadStream(`file://${scratch}/with%20space.txt`, 'stdio');
      assert.equal(encodedSpaced.fileName, 'with space.txt');
      assert.equal(await read(encodedSpaced.stream), 'spaced');
      const encodedAccented = await getFileReadStream(`file://${scratch}/caf%C3%A9%20%E6%97%A5%E6%9C%AC.txt`, 'stdio');
      assert.equal(await read(encodedAccented.stream), 'accented');
      const literalAccented = await getFileReadStream(`file://${accented}`, 'stdio');
      assert.equal(await read(literalAccented.stream), 'accented');
    });

    it('still opens names containing #, ? and %', async () => {
      const names = ['report #1.txt', '100%.txt', 'a%20b.txt', 'bad%zz.txt'];
      for (const name of names) {
        const path = join(scratch, name);
        await fs.writeFile(path, `content of ${name}`);
        const source = await getFileReadStream(`file://${path}`, 'stdio');
        assert.equal(source.fileName, name);
        assert.equal(await read(source.stream), `content of ${name}`);
      }
    });

    // Windows cannot store a name containing ?, so only the other platforms can hold this file
    (process.platform === 'win32' ? it.skip : it)('still opens a name containing ?', async () => {
      const path = join(scratch, 'what?.txt');
      await fs.writeFile(path, 'question');
      assert.equal(await read((await getFileReadStream(`file://${path}`, 'stdio')).stream), 'question');
    });

    it('prefers the file named exactly as written over its decoded twin', async () => {
      await fs.writeFile(join(scratch, 'twin%20name.txt'), 'literal');
      await fs.writeFile(join(scratch, 'twin name.txt'), 'decoded');
      const source = await getFileReadStream(`file://${scratch.split('\\').join('/')}/twin%20name.txt`, 'stdio');
      assert.equal(await read(source.stream), 'literal');
    });

    it('fails for a missing file', async () => {
      await assert.rejects(getFileReadStream(`file://${join(scratch, 'missing.txt')}`, 'stdio'), { code: 'ENOENT' });
    });

    it('fetches http:// links on any host, keeping the name, MIME type and size', async () => {
      const internal = await countingServer('127.0.0.1');
      try {
        const source = await getFileReadStream(`http://127.0.0.1:${internal.port}/report%20one.txt`, 'stdio');
        assert.equal(source.fileName, 'report one.txt');
        assert.equal(await read(source.stream), 'internal secret');
        assert.equal(internal.requests(), 1);
      } finally {
        await closeServer(internal.server);
      }
    });
  });
});
