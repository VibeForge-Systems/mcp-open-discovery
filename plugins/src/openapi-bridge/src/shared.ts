// Tool response contract — mirrors the shape every MCP OD 3.0 plugin handler returns
// (see the host reference plugin net-utils/src/shared.ts). Handlers RETURN these;
// they never throw. isError signals a tool-level failure to the MCP client.

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ToolResponse<T = unknown> {
  content: TextContent[];
  structuredContent?: T;
  isError?: boolean;
}

/** Success response: `text` is the human/agent-facing rendering; `data` is echoed as structuredContent. */
export function buildTextResponse<T>(data: T, text: string): ToolResponse<T> {
  return {
    content: [{ type: 'text', text }],
    structuredContent: data,
  };
}

/** Error response: sets isError so the MCP client sees a tool failure without an exception. */
export function buildErrorResponse(message: string): ToolResponse<{ error: string }> {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: message },
  };
}
