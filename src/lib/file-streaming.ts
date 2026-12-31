/** Streaming file source utilities for memory-efficient uploads (no temp files) */

import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { basename, extname, resolve } from 'path';
import { Readable } from 'stream';
import type { ReadableStream as NodeReadableStream } from 'stream/web';
import { fileURLToPath } from 'url';
import { createPublicOnlyAgents, openHttpSource } from './http-source.ts';

/** Resolved source for an upload URI: a readable stream plus naming/MIME hints */
export interface FileSource {
  /** Binary read stream of the file content */
  stream: Readable;
  /** Best-effort file name (used as default Drive name) */
  fileName: string;
  /** MIME type from the Content-Type header (http/https sources only) */
  contentType?: string;
  /** File size in bytes when known (file:// via stat, http/https via Content-Length) */
  size?: number;
}

/** Common extension → MIME map; falls back to application/octet-stream */
const MIME_BY_EXTENSION: Record<string, string> = {
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rtf': 'application/rtf',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

/** Guess MIME type from file name extension (application/octet-stream fallback) */
export function guessMimeType(fileName: string): string {
  return MIME_BY_EXTENSION[extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

/** Where the server's tools run: a caller over HTTP is not the machine's owner, so it gets no local files and no private network. */
export type SourceTransport = 'stdio' | 'http';

/** The transport recorded by the storage middleware; absent means HTTP. */
export function sourceTransport(extra: { storageContext?: { transport?: { type?: string } } }): SourceTransport {
  return extra.storageContext?.transport?.type === 'stdio' ? 'stdio' : 'http';
}

/** Local paths a file:// URI can name: the text as written, then as a standard file URL, then percent-decoded (so %20 and Unicode escapes open). */
function localPathCandidates(fileUri: string): string[] {
  const rawPath = fileUri.slice('file://'.length);
  const candidates = [rawPath];
  try {
    // The standard form: file:///C:/dir/a%20b.txt on Windows, file:///dir/a%20b.txt elsewhere
    // (a # or ? would be cut off as a fragment or query, naming a different file)
    if (!/[#?]/.test(rawPath)) candidates.push(fileURLToPath(fileUri));
  } catch {
    // not a standard file URL (a relative path, or a name with # or ? that a URL cannot carry)
  }
  try {
    const decoded = decodeURIComponent(rawPath);
    if (decoded !== rawPath) candidates.push(decoded);
  } catch {
    // malformed escapes such as a literal "100%": only the text as written applies
  }
  return candidates.map((candidate) => (candidate.startsWith('/') ? candidate : resolve(candidate)));
}

/**
 * Get readable stream and metadata from a file URI
 *
 * Over stdio, file:// URIs stream from disk and http(s) URIs from any host (plain fetch). Over HTTP,
 * file:// is refused before the disk is touched and http(s) URIs may only reach public addresses.
 *
 * Memory efficiency: both kinds stream (no temp files). Unlike mcp-sheets' getCsvReadStream,
 * this streams binary content (no text encoding) so arbitrary file types can be uploaded.
 *
 * @example
 * ```ts
 * const source = await getFileReadStream('file:///path/to/report.pdf', 'stdio');
 * await drive.files.create({
 *   requestBody: { name: source.fileName },
 *   media: { mimeType: guessMimeType(source.fileName), body: source.stream },
 * });
 * ```
 */
export async function getFileReadStream(fileUri: string, transport: SourceTransport): Promise<FileSource> {
  if (fileUri.startsWith('file://')) {
    if (transport !== 'stdio') throw new Error('file:// sources are not available over HTTP. Use an http(s) link to a public address, or run the server over stdio.');

    let filePath: string | undefined;
    let fileSize = 0;
    let firstError: unknown;
    for (const candidate of localPathCandidates(fileUri)) {
      try {
        fileSize = (await stat(candidate)).size;
        filePath = candidate;
        break;
      } catch (error) {
        firstError ??= error;
      }
    }
    if (filePath === undefined) throw firstError;
    return {
      stream: createReadStream(filePath),
      fileName: basename(filePath),
      size: fileSize,
    };
  }

  if (fileUri.startsWith('http://') || fileUri.startsWith('https://')) {
    if (transport === 'stdio') return fetchLocalSource(fileUri);

    const source = await openHttpSource(fileUri, await createPublicOnlyAgents());
    const contentType = firstHeader(source.headers['content-type'])?.split(';')[0]?.trim();
    const contentLength = firstHeader(source.headers['content-length']);

    return {
      stream: source.stream,
      fileName: getRemoteFileName(firstHeader(source.headers['content-disposition']) ?? null, fileUri),
      ...(contentType && { contentType }),
      ...(contentLength && { size: Number.parseInt(contentLength, 10) }),
    };
  }

  throw new Error(`Invalid file URI: ${fileUri}. Must start with file://, http://, or https://`);
}

/** Stdio: the caller owns the machine, so any host is reachable through fetch. */
async function fetchLocalSource(fileUri: string): Promise<FileSource> {
  const response = await fetch(fileUri);
  if (!response.ok) {
    throw new Error(`Failed to fetch file from ${fileUri}: ${response.statusText}`);
  }

  if (!response.body) {
    throw new Error(`No response body from ${fileUri}`);
  }

  const stream = Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>);
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
  const contentLength = response.headers.get('content-length');

  return {
    stream,
    fileName: getRemoteFileName(response.headers.get('content-disposition'), fileUri),
    ...(contentType && { contentType }),
    ...(contentLength && { size: Number.parseInt(contentLength, 10) }),
  };
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Best-effort file name for a remote source: Content-Disposition, then URL path */
function getRemoteFileName(contentDisposition: string | null, fileUri: string): string {
  if (contentDisposition) {
    const match = /filename="([^"]+)"|filename=([^;]+)/i.exec(contentDisposition);
    const fromHeader = match?.[1] ?? match?.[2];
    if (fromHeader) {
      return fromHeader.trim();
    }
  }

  try {
    return decodeURIComponent(basename(new URL(fileUri).pathname)) || 'upload.bin';
  } catch {
    return 'upload.bin';
  }
}
