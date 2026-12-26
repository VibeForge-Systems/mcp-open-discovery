import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodObject, ZodRawShape } from 'zod';

import { buildDualResponse, buildErrorResponse, type ResponseFormat, type ToolResponse } from './shared';
import {
  ClearAnnotations,
  ClearMemoryInputShape,
  GetMemoryInputShape,
  QueryMemoryInputShape,
  ReadOnlyAnnotations,
  RotateKeyInputShape,
  SaveMemoryInputShape,
  SetMemoryInputShape,
  StatsMemoryInputShape,
  MigrateFilesystemInputSchema,
  WriteAnnotations,
  MergeMemoryInputShape,
} from './types';
import {
  clearMemory,
  getMemoryStats,
  getMemoryValue,
  mergeMemoryValue,
  migrateMemoryFromFilesystem,
  rotateMemoryKey,
  saveMemory,
  setMemoryValue,
  queryMemory,
} from './store';

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape | ZodObject;
  handler: (...args: any[]) => Promise<ToolResponse>;
  annotations: Record<string, unknown>;
};

// Compact JSON. Indentation grows with depth, and can make a value many times its stored size.
function buildJsonResponse<T>(data: T): ToolResponse {
  return buildDualResponse(data, JSON.stringify(data));
}

function buildTextResponse<T>(data: T, markdown: () => string, format: ResponseFormat): ToolResponse {
  if (format === 'json') {
    return buildJsonResponse(data);
  }
  const { structuredContent: _structured, ...text } = buildDualResponse(data, markdown());
  return text;
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_memory_get',
    description: 'Get a CI object from CMDB memory by key.',
    inputSchema: GetMemoryInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ response_format, key }) => {
      try {
        const result = getMemoryValue(key);
        const markdown = (): string =>
          result.value !== null
            ? `## CI: ${result.key}\n\n\`\`\`json\n${JSON.stringify(result.value)}\n\`\`\``
            : `No CI found for key: ${result.key}`;
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to get memory value');
      }
    },
  },
  {
    name: 'mcp_od_memory_set',
    description: 'Store a CI object in CMDB memory.',
    inputSchema: SetMemoryInputShape,
    annotations: WriteAnnotations,
    handler: async ({ key, value }) => {
      try {
        return buildJsonResponse(setMemoryValue(key, value));
      } catch (error) {
        return buildErrorResponse(error, 'Failed to store memory value');
      }
    },
  },
  {
    name: 'mcp_od_memory_merge',
    description: 'Merge data into an existing CI in CMDB memory.',
    inputSchema: MergeMemoryInputShape,
    annotations: WriteAnnotations,
    handler: async ({ key, value }) => {
      try {
        return buildJsonResponse(mergeMemoryValue(key, value));
      } catch (error) {
        return buildErrorResponse(error, 'Failed to merge memory value');
      }
    },
  },
  {
    name: 'mcp_od_memory_query',
    description:
      'Query CMDB memory for CIs matching a pattern. Returns one page: count is every match, and nextOffset, when present, is the offset of the next page.',
    inputSchema: QueryMemoryInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ pattern, limit, offset, response_format }) => {
      try {
        const result = queryMemory(pattern, limit, offset);
        const lines = Object.entries(result.matches).map(([key, value]) => JSON.stringify({ [key]: value }));
        const shown =
          result.returned === result.count
            ? ''
            : `Showing ${result.returned} from offset ${result.offset}.` +
              (result.nextOffset === undefined ? '' : ` Pass offset ${result.nextOffset} for more.`) +
              '\n\n';
        const markdown = (): string =>
          `## Matching CIs (${result.count})\n\n${shown}\`\`\`json\n${lines.join('\n')}\n\`\`\``;
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to query memory');
      }
    },
  },
  {
    name: 'mcp_od_memory_clear',
    description: 'Clear all memory data from in-memory and SQLite storage.',
    inputSchema: ClearMemoryInputShape,
    annotations: ClearAnnotations,
    handler: async () => {
      try {
        return buildJsonResponse(clearMemory());
      } catch (error) {
        return buildErrorResponse(error, 'Failed to clear memory');
      }
    },
  },
  {
    name: 'mcp_od_memory_stats',
    description: 'Get statistics about CMDB memory usage.',
    inputSchema: StatsMemoryInputShape,
    annotations: ReadOnlyAnnotations,
    handler: async ({ response_format }) => {
      try {
        const result = getMemoryStats();
        const markdown = (): string =>
          `## Memory Statistics\n\n| Metric | Value |\n|---|---|\n| In-Memory CIs | ${result.inMemoryCIs} |\n| SQLite CIs | ${result.sqliteCIs} |\n| Not Yet Saved | ${result.unsavedCIs} |\n| Total Size | ${result.totalSizeBytes} bytes |\n| Audit Entries | ${result.auditEntries} |\n| Oldest CI | ${result.oldestCI || 'N/A'} |\n| Newest CI | ${result.newestCI || 'N/A'} |\n| Auto-Save | ${result.autoSave.enabled} (${result.autoSave.intervalMs}ms) |`;
        return buildTextResponse(result, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to get memory stats');
      }
    },
  },
  {
    name: 'mcp_od_memory_rotate_key',
    description:
      'Not supported: memory-cmdb stores data as plaintext and has no encryption key to rotate. This tool reports that plainly rather than claiming a rotation it never performed. Use the credentials plugin for anything secret.',
    inputSchema: RotateKeyInputShape,
    annotations: WriteAnnotations,
    handler: async () => {
      try {
        return buildJsonResponse(rotateMemoryKey());
      } catch (error) {
        return buildErrorResponse(error, 'Failed to rotate memory key');
      }
    },
  },
  {
    name: 'mcp_od_memory_save',
    description:
      'Write what is not in SQLite yet. Each set and merge is written at once, so this only matters after a write that failed.',
    inputSchema: SaveMemoryInputShape,
    annotations: WriteAnnotations,
    handler: async () => {
      try {
        return buildJsonResponse(saveMemory());
      } catch (error) {
        return buildErrorResponse(error, 'Failed to save memory');
      }
    },
  },
  {
    name: 'mcp_od_memory_migrate_from_filesystem',
    description:
      'Import the older memory_data.json from the data directory into SQLite. It reads that file only, and replaces items with the same key.',
    inputSchema: MigrateFilesystemInputSchema,
    annotations: WriteAnnotations,
    handler: async () => {
      try {
        return buildJsonResponse(migrateMemoryFromFilesystem());
      } catch (error) {
        return buildErrorResponse(error, 'Failed to migrate memory from filesystem');
      }
    },
  },
];

export async function createPlugin(server: McpServer): Promise<void> {
  for (const tool of toolDefinitions) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      tool.handler as unknown as Parameters<typeof server.registerTool>[2],
    );
  }
}
