import { z } from 'zod';

import { ResponseFormatSchema, type ResponseFormat, type ToolResponse } from './shared';

export { ResponseFormatSchema };
export type { ResponseFormat, ToolResponse };

export interface ToolAnnotationHints {
  [key: string]: unknown;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const ReadOnlyAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const WriteAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const ClearAnnotations: ToolAnnotationHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const CiValueSchema = z.record(z.string(), z.unknown());

// The longest key mcp_od_memory_set and mcp_od_memory_merge accept, in UTF-16 code units. A CI key
// names one item, such as ci:host:192.168.1.10, and a full DNS name (at most 253 characters) with a
// type prefix fits several times over. The bound also caps what one key can add to a query, whose
// cost grows with key length (see globToMatcher in store.ts). An import keeps to it too. A longer key
// already in the database still loads, and stays readable by mcp_od_memory_get and matchable by
// mcp_od_memory_query.
export const MAX_MEMORY_KEY_LENGTH = 1024;

// The longest pattern mcp_od_memory_query accepts, in UTF-16 code units.
export const MAX_QUERY_PATTERN_LENGTH = 512;

// How many items one mcp_od_memory_query answer holds, unless the caller asks otherwise, and at most.
export const DEFAULT_QUERY_LIMIT = 100;
export const MAX_QUERY_LIMIT = 1000;

export const GetMemoryInputShape = {
  key: z.string().min(1).describe('CI key (e.g., ci:host:192.168.1.10)'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const SetMemoryInputShape = {
  key: z.string().min(1).max(MAX_MEMORY_KEY_LENGTH).describe('CI key (e.g., ci:host:192.168.1.10)'),
  value: CiValueSchema.describe('CI object to store'),
} satisfies z.ZodRawShape;

export const MergeMemoryInputShape = {
  key: z.string().min(1).max(MAX_MEMORY_KEY_LENGTH).describe('CI key (e.g., ci:host:192.168.1.10)'),
  value: CiValueSchema.describe('Partial CI object to merge'),
} satisfies z.ZodRawShape;

export const QueryMemoryInputShape = {
  pattern: z.string().max(MAX_QUERY_PATTERN_LENGTH).optional().describe('Optional wildcard pattern such as ci:host:*'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUERY_LIMIT)
    .default(DEFAULT_QUERY_LIMIT)
    .describe('Most items to return. An answer also ends at about 1 MiB of stored data'),
  offset: z.number().int().min(0).default(0).describe('Matches to skip: the nextOffset of the previous answer'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const ClearMemoryInputShape = {} satisfies z.ZodRawShape;

export const StatsMemoryInputShape = {
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const RotateKeyInputShape = {} satisfies z.ZodRawShape;

export const SaveMemoryInputShape = {} satisfies z.ZodRawShape;

// Strict, so that a caller who names another file is refused instead of getting this one.
export const MigrateFilesystemInputSchema = z.strictObject({});

export type CiValue = z.infer<typeof CiValueSchema>;

export interface MemoryGetResult {
  key: string;
  value: CiValue | null;
}

export interface MemoryQueryResult {
  count: number;
  pattern?: string;
  offset: number;
  returned: number;
  nextOffset?: number;
  matches: Record<string, CiValue>;
}

export interface MemoryMutationResult {
  success: true;
  key: string;
  savedCount: number;
  value: CiValue;
}

export interface MemoryClearResult {
  success: true;
  clearedMemoryCount: number;
  clearedPersistentCount: number;
}

export interface MemoryStatsResult {
  inMemoryCIs: number;
  sqliteCIs: number;
  unsavedCIs: number;
  totalSizeBytes: number;
  auditEntries: number;
  oldestCI: string | null;
  newestCI: string | null;
  autoSave: {
    enabled: boolean;
    intervalMs: number;
  };
}

export interface MemorySaveResult {
  success: true;
  savedCount: number;
  count: number;
}

export interface MemoryMigrateResult {
  success: true;
  migratedCount: number;
  sourcePath: string;
}
