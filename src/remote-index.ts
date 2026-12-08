import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { RemoteClient, RemoteError } from './remote.js';
import { VERSION } from './version.js';

// Explicit home: no cwd/global config or process-secret fallback.
const home = process.env.MCP_SEMANTIC_REMOTE_HOME;
if (!home || !isAbsolute(home)) throw new Error('remote requires explicit absolute profile home');
const config = JSON.parse(readFileSync(join(home, 'nachos', 'config.json'), 'utf8'));
const client = new RemoteClient(home, config);
await client.capabilities();
const server = new McpServer(
  { name: 'mcp-semantic-search-remote-v2', version: VERSION },
  { capabilities: { resources: {} } },
);
const root = 'nachos-remote://entries/';
const render = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
server.registerTool(
  'nachos_remote',
  {
    description:
      'Authenticated v2 server memory: private default, explicit owner sharing, UUID shared references, own aliases. Server ordering/cosine rank, NOT confidence/local similarity. No metadata ACL, local embedding, history/revert/reconciliation/provenance/atomic batch/idempotency keys. Unknown mutation outcome requires canonical readback; never blindly retry promotion.',
    inputSchema: z.strictObject({
      operation: z.string(),
      arguments: z
        .record(z.string(), z.unknown())
        .describe(
          'get/resource/remove: id UUID; alias: key; put: key,title,summary,category,body; promote: id,visibility private/team/common; search: q,limit<=100; list/manifest/resources: limit<=100,after UUID; capabilities/stats: empty; multi_put: items of five put fields,max25,start checkpoint. Partial outcomes are not atomic success.',
        ),
    }),
  },
  async ({ operation, arguments: args }) => {
    try {
      return render(await client.call(operation, args));
    } catch (error) {
      const e = error instanceof RemoteError ? error : new RemoteError('invalid_arguments');
      return { ...render({ error: e.code, outcome: e.uncertain ? 'unknown' : 'rejected' }), isError: true };
    }
  },
);
// The legacy local batch seam is deliberately absent; callers get unknown-tool, not fake parity.
server.server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
  const page = await client.call('resources', request.params?.cursor ? { after: request.params.cursor } : {});
  return {
    resources: page.entries.map((entry: { id: string; title: string }) => ({
      uri: root + entry.id,
      name: entry.id,
      title: entry.title,
      mimeType: 'application/json',
    })),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
});
server.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
  await client.capabilities();
  return {
    resourceTemplates: [{ uriTemplate: root + '{id}', name: 'remote_entry_uuid', mimeType: 'application/json' }],
  };
});
server.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;
  if (!uri.startsWith(root)) throw new Error('unsupported resource');
  const value = await client.call('resource', { id: uri.slice(root.length) });
  return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(value) }] };
});
await server.connect(new StdioServerTransport());
