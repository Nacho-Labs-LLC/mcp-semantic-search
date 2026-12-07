import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  captureBoundedStderr,
  formatErrorWithDiagnostics,
  retryIntegration,
  runWithCleanup,
} from './integration-support.mjs';

// Remote-mode smoke test: drives the compiled server exactly as Claude Code/
// Codex/Cursor would (stdio MCP transport, real tool calls), with
// MCP_SEMANTIC_REMOTE_URL/TOKEN set so it talks to a REAL running
// nachos-server instead of a local JSON file. Requires
// MCP_SEMANTIC_TEST_REMOTE_URL + MCP_SEMANTIC_TEST_REMOTE_TOKEN in the
// environment (a real nachos-server + a real principal token) -- skips
// itself when they're absent rather than failing CI runs that don't have
// a company-brain instance available.

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverEntry = resolve(repositoryRoot, 'dist', 'index.js');

const remoteUrl = process.env.MCP_SEMANTIC_TEST_REMOTE_URL;
const remoteToken = process.env.MCP_SEMANTIC_TEST_REMOTE_TOKEN;

async function runRemoteSmokeAttempt() {
  const testDocId = `remote-smoke-${Date.now()}`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: repositoryRoot,
    env: {
      ...process.env,
      MCP_SEMANTIC_REMOTE_URL: remoteUrl,
      MCP_SEMANTIC_REMOTE_TOKEN: remoteToken,
    },
    stderr: 'pipe',
  });
  const stderr = captureBoundedStderr(transport.stderr);
  const client = new Client({ name: 'mcp-semantic-search-remote-integration-test', version: '1.0.0' });
  let connected = false;

  return runWithCleanup(
    async () => {
      try {
        await client.connect(transport);
        connected = true;

        const health = await client.callTool({ name: 'semantic_health', arguments: {} });
        assert.match(
          health.content[0]?.text ?? '',
          /Healthy/,
          'remote mode should report healthy against a live server',
        );

        const indexed = await client.callTool({
          name: 'semantic_index',
          arguments: {
            id: testDocId,
            text: 'Remote-mode MCP smoke test document, proving Claude Code style tool calls reach the real company-brain backend.',
            metadata: { kind: 'test' },
          },
        });
        assert.match(indexed.content[0]?.text ?? '', /Indexed/);

        // The REAL proof this is remote, not local: fetch the same entry
        // directly from nachos-server's HTTP API with the same token and
        // confirm it's actually there -- not just that the MCP tool call
        // returned success text.
        const direct = await fetch(`${remoteUrl}/v1/entries/${encodeURIComponent(testDocId)}`, {
          headers: { Authorization: `Bearer ${remoteToken}` },
        });
        assert.equal(direct.status, 200, 'the document indexed via MCP must be fetchable directly from nachos-server');
        const directBody = await direct.json();
        assert.match(directBody.entry.body, /Remote-mode MCP smoke test document/);

        const searched = await client.callTool({
          name: 'semantic_search',
          arguments: { query: 'company-brain backend proof', limit: 5, minSimilarity: 0 },
        });
        const resourceLinks = searched.content.filter((block) => block.type === 'resource_link');
        assert.ok(
          resourceLinks.some((block) => block.name === testDocId),
          `semantic_search over MCP should find the document via the real server-side hybrid search, got links: ${JSON.stringify(resourceLinks.map((b) => b.name))}`,
        );

        // clear() must be refused in remote mode -- it would otherwise mean
        // "delete everything this principal can see," which can include
        // common/team entries that aren't solely theirs to destroy.
        const cleared = await client.callTool({ name: 'semantic_clear', arguments: { confirm: true } });
        const clearedText = cleared.content[0]?.text ?? '';
        assert.ok(
          cleared.isError || /not supported in remote mode/.test(clearedText),
          `semantic_clear must be refused in remote mode, got: ${clearedText}`,
        );

        const removed = await client.callTool({ name: 'semantic_remove', arguments: { id: testDocId } });
        assert.match(removed.content[0]?.text ?? '', /Removed/);

        const directAfterRemove = await fetch(`${remoteUrl}/v1/entries/${encodeURIComponent(testDocId)}`, {
          headers: { Authorization: `Bearer ${remoteToken}` },
        });
        assert.equal(directAfterRemove.status, 404, 'removal via MCP must actually delete it server-side');
      } catch (error) {
        throw formatErrorWithDiagnostics(error, stderr.read());
      }
    },
    async () => {
      try {
        if (connected) {
          await client.close();
        }
      } finally {
        stderr.dispose();
      }
    },
  );
}

test(
  'remote mode: MCP tool calls reach a real nachos-server, not a local file',
  {
    timeout: 60_000,
    skip:
      !remoteUrl || !remoteToken
        ? 'set MCP_SEMANTIC_TEST_REMOTE_URL/TOKEN to run this against a live nachos-server'
        : false,
  },
  async () => {
    await retryIntegration(runRemoteSmokeAttempt, { attempts: 2, delayMs: 2_000 });
  },
);
