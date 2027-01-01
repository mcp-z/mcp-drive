import type { EnrichedExtra } from '@mcp-z/oauth-google';
import { schemas } from '@mcp-z/oauth-google';

const { AuthRequiredBranchSchema } = schemas;

import { drive as driveApi } from '@googleapis/drive';
import type { CallToolResult } from '@mcp-z/server';
import { type FileSource, openFileSource, ProtocolError, ProtocolErrorCode } from '@mcp-z/server';
import { z } from 'zod';
import { googleAuth } from '../../lib/google-auth.ts';
import { guessMimeType } from '../../lib/guess-mime-type.ts';
import type { StorageExtra } from '../../types.ts';

const inputSchema = z.object({
  sourceUri: z.string().trim().min(1).describe('File URI to upload: an http(s) link to a public address, or (stdio only) a file:// path or any http(s) link'),
  name: z.string().trim().min(1).optional().describe('File name in Drive, including extension (defaults to the source file name)'),
  mimeType: z.string().trim().min(1).optional().describe('MIME type, e.g. application/pdf (defaults to the Content-Type header or detection from the file extension)'),
  parentId: z.string().optional().describe('Parent folder ID (omit to upload to My Drive root)'),
  description: z.string().optional().describe('Description to store in the file metadata'),
});

// Success branch schema
const successBranchSchema = z.object({
  type: z.literal('success'),
  operationSummary: z.string().describe('Summary of the file upload operation'),
  itemsProcessed: z.number().describe('Total items attempted (always 1 for single file)'),
  itemsChanged: z.number().describe('Successfully uploaded files (always 1 on success)'),
  completedAt: z.string().describe('ISO datetime when operation completed'),
  id: z.string().describe('ID of the uploaded file'),
  name: z.string().describe('Name of the uploaded file'),
  mimeType: z.string().describe('MIME type of the uploaded file'),
  size: z.string().optional().describe('Size of the uploaded file in bytes, as Drive reports it; absent when Drive does not report one'),
  md5Checksum: z.string().optional().describe('MD5 checksum of the stored content, as Drive reports it; absent for content Drive does not hash'),
  sha256Checksum: z.string().optional().describe('SHA-256 checksum of the stored content, as Drive reports it; absent when Drive has not computed one'),
  webViewLink: z.string().describe('URL to view the file in Drive'),
  parentId: z.string().optional().describe('ID of the parent folder'),
  parentName: z.string().optional().describe('Name of the parent folder'),
});

// Output schema with auth_required support
const outputSchema = z.discriminatedUnion('type', [successBranchSchema, AuthRequiredBranchSchema]);

const config = {
  title: 'Upload File',
  description:
    'Upload a file to Google Drive from an http(s):// link or, when the server runs over stdio, a file:// path. Over HTTP only public http(s) addresses are accepted: file:// and private or local addresses are refused. Content is streamed from the source (no temp files) in a single multipart request. Returns file ID for use in other operations.',
  inputSchema,
  outputSchema: z.object({
    result: outputSchema,
  }),
} as const;

// Export types for strong typing in tests
export type Input = z.infer<typeof inputSchema>;
export type Output = z.infer<typeof outputSchema>;

async function handler({ sourceUri, name, mimeType, parentId, description }: Input, extra: EnrichedExtra & Partial<StorageExtra>): Promise<CallToolResult> {
  const logger = extra.logger;
  logger.info('drive.file.upload called', {
    sourceUri,
    name: name || 'auto',
    parentId: parentId || 'root',
  });

  // One controller ends the request to Google when the source breaks or the caller cancels; the source is destroyed when the call fails or is cancelled
  const abort = new AbortController();
  let source: FileSource | undefined;
  let sourceError: Error | undefined;
  const onCancel = () => {
    sourceError ??= new Error('upload cancelled');
    source?.stream.destroy(sourceError);
    abort.abort();
  };
  // The SDK's abort signal for this request: it fires when the caller cancels or disconnects
  const requestSignal = extra.mcpReq?.signal;
  if (requestSignal?.aborted) onCancel();
  else requestSignal?.addEventListener('abort', onCancel, { once: true });

  try {
    // Stream source content directly from URI (no temp files); refused sources fail before any Drive call
    // Only a server run over stdio is on the machine's owner's side: anything else, a missing transport included, gets no local files and no private network
    const stdio = extra.storageContext?.transport?.type === 'stdio';
    source = await openFileSource(sourceUri, { allowLocalFiles: stdio, allowPrivateAddresses: stdio, signal: requestSignal });
    const stream = source.stream;
    // The Google client does not pass a body error on, so the request would stall: abort it instead
    stream.on('error', (error: Error) => {
      sourceError ??= error;
      abort.abort();
    });
    if (abort.signal.aborted) stream.destroy(sourceError);
    const drive = driveApi({ version: 'v3', auth: googleAuth(extra.authContext.auth) });
    const finalName = name || source.fileName;
    const finalMimeType = mimeType || source.contentType || guessMimeType(finalName);

    // Create the file with streamed content (multipart upload; the client pipes the
    // stream body through without buffering it into memory)
    const response = await drive.files.create(
      {
        requestBody: {
          name: finalName,
          mimeType: finalMimeType,
          parents: parentId ? [parentId] : null,
          ...(description && { description }),
        },
        media: { mimeType: finalMimeType, body: source.stream },
        supportsAllDrives: true,
        fields: 'id,name,mimeType,size,md5Checksum,sha256Checksum,webViewLink,parents',
      },
      { signal: abort.signal }
    );

    const res = response.data;
    const id = res.id ?? '';
    const resultName = res.name ?? finalName;
    const resultMimeType = res.mimeType ?? finalMimeType;
    // Drive's own values only: a caller checks them against the bytes it sent.
    const size = res.size ?? undefined;
    const md5Checksum = res.md5Checksum ?? undefined;
    const sha256Checksum = res.sha256Checksum ?? undefined;
    const webViewLink = res.webViewLink ?? '';
    const parents = (res.parents as string[] | undefined) || [];

    // Fetch parent name if parentId was provided
    let parentName: string | undefined;
    let actualParentId: string | undefined;

    if (parents.length > 0) {
      actualParentId = parents[0];

      if (actualParentId === 'root') {
        parentName = 'My Drive';
      } else if (actualParentId) {
        try {
          const parentResponse = await drive.files.get({
            fileId: actualParentId,
            fields: 'name',
            supportsAllDrives: true,
          });
          parentName = (parentResponse.data.name as string | undefined) || actualParentId;
        } catch (e) {
          logger.info('Failed to fetch parent name', {
            parentId: actualParentId,
            error: e,
          });
          parentName = actualParentId; // Fallback to ID
        }
      }
    }

    const locationSummary = parentName ? ` in "${parentName}"` : ' in My Drive';

    logger.info('drive.file.upload success', {
      id,
      name: resultName,
      size,
      parentId: actualParentId,
    });

    // Build result object with operation metadata
    const result: Output = {
      type: 'success' as const,
      operationSummary: `Uploaded "${resultName}"${locationSummary}`,
      itemsProcessed: 1,
      itemsChanged: 1,
      completedAt: new Date().toISOString(),
      id,
      name: resultName,
      mimeType: resultMimeType,
      ...(size && { size }),
      ...(md5Checksum && { md5Checksum }),
      ...(sha256Checksum && { sha256Checksum }),
      webViewLink,
      ...(actualParentId && { parentId: actualParentId }),
      ...(parentName && { parentName }),
    };

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(result),
        },
      ],
      structuredContent: { result },
    };
  } catch (caught) {
    // An aborted request says only that it was aborted: the reason is the source's error or the cancellation
    const error = sourceError ?? caught;
    source?.stream.destroy();
    const message = error instanceof Error ? error.message : String(error);
    logger.error('drive.file.upload error', { error: message });

    // Throw ProtocolError for proper MCP error handling
    throw new ProtocolError(ProtocolErrorCode.InternalError, `Error uploading file: ${message}`, {
      stack: error instanceof Error ? error.stack : undefined,
    });
  } finally {
    requestSignal?.removeEventListener('abort', onCancel);
  }
}

export default function createTool() {
  return {
    name: 'file-upload' as const,
    config,
    handler,
  };
}
