import fs from "node:fs";
import path from "node:path";
import { BRAIN_OPENAI_TOOLS, normalizeModelToolResponse } from "./lib/tool-protocol.ts";

interface ProbeResult {
  model: string;
  httpStatus: number;
  latencyMs: number;
  nativeToolCallsSupported: boolean;
  fallbackUsed: boolean;
  mode: string;
  toolCallCount: number;
  error?: string;
}

async function probeModel(baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> {
  const startedAt = Date.now();
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: false,
        tools: BRAIN_OPENAI_TOOLS,
        tool_choice: "auto",
        messages: [
          {
            role: "system",
            content:
              "You are a tool-calling probe. Call the read_file tool for path 'package.json'. If native tool calls are unsupported, output a fenced ===TOOL_CALL:=== JSON block with {\"name\":\"read_file\",\"arguments\":{\"path\":\"package.json\"}} and ===END_TOOL_CALL===.",
          },
          { role: "user", content: "Read package.json using the read_file tool." },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    });

    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      return {
        model,
        httpStatus: res.status,
        latencyMs,
        nativeToolCallsSupported: false,
        fallbackUsed: false,
        mode: "error",
        toolCallCount: 0,
        error: `HTTP ${res.status}: ${detail}`,
      };
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: unknown[] } }>;
    };
    const normalized = normalizeModelToolResponse({
      message: payload.choices?.[0]?.message as { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> },
    });

    return {
      model,
      httpStatus: res.status,
      latencyMs,
      nativeToolCallsSupported: normalized.mode === "native",
      fallbackUsed: normalized.mode === "fallback",
      mode: normalized.mode,
      toolCallCount: normalized.toolCalls.length,
    };
  } catch (err) {
    return {
      model,
      httpStatus: 0,
      latencyMs: Date.now() - startedAt,
      nativeToolCallsSupported: false,
      fallbackUsed: false,
      mode: "error",
      toolCallCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run") || process.argv.includes("--dryRun");
  if (dryRun) {
    const mockNative = normalizeModelToolResponse({
      message: {
        content: null,
        tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: '{"path":"package.json"}' } }],
      },
    });
    const mockFallback = normalizeModelToolResponse({
      message: {
        content: '===TOOL_CALL:===\n{"name":"read_file","arguments":{"path":"package.json"}}\n===END_TOOL_CALL===',
      },
    });
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          toolCount: BRAIN_OPENAI_TOOLS.length,
          mockNative,
          mockFallback,
        },
        null,
        2
      )
    );
    return;
  }

  const repoRoot = path.resolve(import.meta.dir, "..");
  const bridgePath = process.env.OMNIROUTE_BRIDGE_PATH || path.join(repoRoot, ".omniroute-data", "mcp-bridge.json");
  if (!fs.existsSync(bridgePath)) {
    throw new Error(`Bridge file not found at ${bridgePath}. Start the stack or pass --dry-run.`);
  }
  const bridge = JSON.parse(fs.readFileSync(bridgePath, "utf8")) as { baseUrl?: string; apiKey?: string };
  const baseUrl = (bridge.baseUrl || "http://127.0.0.1:20128/v1").replace(/\/+$/, "");
  const apiKey = bridge.apiKey || "";
  if (!apiKey) {
    throw new Error(`No apiKey found in ${bridgePath}`);
  }

  const results = await Promise.all([
    probeModel(baseUrl, apiKey, "brain-code"),
    probeModel(baseUrl, apiKey, "brain-think"),
  ]);
  console.log(JSON.stringify({ dryRun: false, baseUrl, results }, null, 2));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[poc-tool-calling][error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
