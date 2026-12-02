import { z } from "zod";

export const ReadFileArgsSchema = z.object({
  path: z.string().min(1),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});

export const ApplyPatchArgsSchema = z.object({
  path: z.string().min(1),
  search: z.string().min(1),
  replace: z.string(),
});

export const RunVerifyArgsSchema = z.object({
  profile: z.string().min(1),
}).strict();

export const ListDirectoryArgsSchema = z.object({
  path: z.string().optional(),
  maxDepth: z.number().int().min(1).max(4).optional(),
  maxEntries: z.number().int().min(1).max(200).optional(),
});

export const SearchCodeArgsSchema = z.object({
  query: z.string().min(1),
  path: z.string().optional(),
  maxResults: z.number().int().min(1).max(50).optional(),
});

export const TOOL_ARG_SCHEMAS = {
  read_file: ReadFileArgsSchema,
  apply_patch: ApplyPatchArgsSchema,
  run_verify: RunVerifyArgsSchema,
  list_directory: ListDirectoryArgsSchema,
  search_code: SearchCodeArgsSchema,
} as const;

export type BrainToolName = keyof typeof TOOL_ARG_SCHEMAS;

export interface OpenAIToolDefinition {
  type: "function";
  function: {
    name: BrainToolName;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export const BRAIN_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a text file inside the approved workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path." },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description: "Replace a unique search block in an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path." },
          search: { type: "string", description: "Exact unique text to replace." },
          replace: { type: "string", description: "Replacement text." },
        },
        required: ["path", "search", "replace"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_verify",
      description:
        "Run an approved verification profile (e.g., 'tests', 'typecheck', 'build', or 'default' when verifyCmd was provided). Arbitrary shell commands are rejected.",
      parameters: {
        type: "object",
        properties: {
          profile: {
            type: "string",
            description: "Approved verification profile name (e.g., 'tests', 'typecheck', 'build', or 'default').",
          },
        },
        required: ["profile"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List files and subdirectories inside the approved workspace (excludes .git, node_modules, .orchestrator, .env*).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional workspace-relative directory path (defaults to '.')." },
          maxDepth: { type: "integer", minimum: 1, maximum: 4 },
          maxEntries: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_code",
      description: "Search source files inside the approved workspace for a text query (returns path:lineNumber: line).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Non-empty text substring to search for." },
          path: { type: "string", description: "Optional workspace-relative subdirectory to search." },
          maxResults: { type: "integer", minimum: 1, maximum: 50 },
        },
        required: ["query"],
      },
    },
  },
];

export interface NormalizedToolCall {
  id: string;
  name: BrainToolName;
  arguments: Record<string, unknown>;
}

export interface NormalizedToolResponse {
  mode: "native" | "fallback" | "text";
  toolCalls: NormalizedToolCall[];
  textContent: string;
}

interface RawToolCallFragment {
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

function validateToolCall(id: string, rawName: unknown, rawArgs: unknown): NormalizedToolCall {
  if (typeof rawName !== "string" || !(rawName in TOOL_ARG_SCHEMAS)) {
    throw new Error(`Unknown tool name: ${String(rawName)}`);
  }
  const name = rawName as BrainToolName;
  let parsedArgs: unknown = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      parsedArgs = JSON.parse(rawArgs);
    } catch (err) {
      throw new Error(
        `Malformed JSON arguments for tool '${name}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  const validated = TOOL_ARG_SCHEMAS[name].safeParse(parsedArgs);
  if (!validated.success) {
    throw new Error(`Invalid arguments for tool '${name}': ${validated.error.message}`);
  }
  return {
    id: id || `call_${name}`,
    name,
    arguments: validated.data as Record<string, unknown>,
  };
}

export function assembleStreamedToolCalls(chunks: Array<{ delta?: { tool_calls?: RawToolCallFragment[] } }>): Array<{
  id: string;
  function: { name: string; arguments: string };
}> {
  const byIndex = new Map<number, { id: string; name: string; arguments: string }>();
  for (const chunk of chunks) {
    const frags = chunk?.delta?.tool_calls;
    if (!Array.isArray(frags)) continue;
    for (const frag of frags) {
      const idx = typeof frag.index === "number" ? frag.index : 0;
      const entry = byIndex.get(idx) ?? { id: "", name: "", arguments: "" };
      if (frag.id) entry.id = frag.id;
      if (frag.function?.name) entry.name += frag.function.name;
      if (frag.function?.arguments) entry.arguments += frag.function.arguments;
      byIndex.set(idx, entry);
    }
  }
  return Array.from(byIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([idx, e]) => ({
      id: e.id || `call_${idx}`,
      function: { name: e.name, arguments: e.arguments },
    }));
}

export function normalizeModelToolResponse(input: {
  message?: { content?: string | null; tool_calls?: RawToolCallFragment[] };
  streamChunks?: Array<{ delta?: { tool_calls?: RawToolCallFragment[]; content?: string } }>;
}): NormalizedToolResponse {
  const nativeCalls =
    Array.isArray(input.message?.tool_calls) && input.message.tool_calls.length > 0
      ? input.message.tool_calls
      : Array.isArray(input.streamChunks)
        ? assembleStreamedToolCalls(input.streamChunks)
        : [];

  if (nativeCalls.length > 0) {
    const toolCalls = nativeCalls.map((tc, i) =>
      validateToolCall(tc.id || `native_${i}`, tc.function?.name, tc.function?.arguments)
    );
    return {
      mode: "native",
      toolCalls,
      textContent: typeof input.message?.content === "string" ? input.message.content : "",
    };
  }

  const text =
    typeof input.message?.content === "string"
      ? input.message.content
      : Array.isArray(input.streamChunks)
        ? input.streamChunks.map((c) => c.delta?.content ?? "").join("")
        : "";

  const fallbackMatches = Array.from(text.matchAll(/===TOOL_CALL:===\s*\r?\n([\s\S]*?)\r?\n===END_TOOL_CALL===/g));
  if (fallbackMatches.length > 0) {
    const toolCalls = fallbackMatches.map((m, i) => {
      let obj: { id?: string; name?: unknown; arguments?: unknown };
      try {
        obj = JSON.parse(m[1].trim()) as { id?: string; name?: unknown; arguments?: unknown };
      } catch (err) {
        throw new Error(
          `Malformed fallback ===TOOL_CALL:=== JSON: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return validateToolCall(obj.id || `fallback_${i}`, obj.name, obj.arguments);
    });
    return { mode: "fallback", toolCalls, textContent: text };
  }

  return { mode: "text", toolCalls: [], textContent: text };
}
