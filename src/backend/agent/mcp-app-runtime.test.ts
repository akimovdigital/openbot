import type { ConversationSnapshot, McpServerConfig } from "@openbot/contracts/ipc";
import { MCP_APP_HTML_MIME_TYPE } from "@openbot/contracts/mcp-apps";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { McpAppRuntime, type McpAppGatewayPort } from "./mcp-app-runtime";

const SERVER: McpServerConfig = {
  id: "mcp-flow-1",
  name: "google-flow",
  transport: "http",
  enabled: true,
  command: "",
  args: [],
  env: [],
  envPassthrough: [],
  workingDirectory: "",
  url: "http://127.0.0.1:27131/mcp",
  headers: [],
};

function createHarness(options: { readCount?: { value: number } } = {}) {
  const snapshot: ConversationSnapshot = {
    agentId: "agent-1",
    threadId: "thread-1",
    activeTurnId: "turn-1",
    revision: 0,
    messages: [],
  };
  const emitted: string[] = [];
  const tracked: Array<{ itemId: string; turnId: string }> = [];
  const readCount = options.readCount ?? { value: 0 };

  const mcp: McpAppGatewayPort = {
    enabled: () => [SERVER],
    listToolMeta: () =>
      Effect.succeed(
        new Map([
          [
            "flow_generate_video",
            { resourceUri: "ui://google-flow/media-widget.html", title: "Google Flow Video" },
          ],
        ]),
      ),
    readResource: (_config, uri) => {
      readCount.value += 1;
      return Effect.succeed({
        contents: [
          {
            uri,
            mimeType: MCP_APP_HTML_MIME_TYPE,
            text: "<!doctype html><html><body><div id='widget'>Flow</div></body></html>",
          },
        ],
      });
    },
  };

  const conversation = {
    ensureSnapshot: () => snapshot,
    emitConversation: (_s: ConversationSnapshot, eventType?: string) => {
      emitted.push(eventType ?? "updated");
    },
  };

  const mailbox = {
    storeGeneratedAttachment: vi.fn((input: { bytes?: Uint8Array; name?: string; mimeType?: string }) =>
      Effect.succeed({
        id: "att-1",
        name: input.name ?? "widget.html",
        size: input.bytes?.byteLength ?? 0,
        kind: "file" as const,
        mimeType: input.mimeType ?? "text/html",
        previewKind: "file" as const,
        previewUrl: "openbot-attachment://file/att-1",
      }),
    ),
  };

  const runtime = new McpAppRuntime({
    conversation: conversation as never,
    mailbox: mailbox as never,
    mcp,
    hooks: {
      trackItem: (itemId, turnId) => tracked.push({ itemId, turnId }),
    },
  });

  return { runtime, snapshot, emitted, tracked, mailbox, readCount };
}

describe("McpAppRuntime", () => {
  it("mounts a widget on mcpToolCall start, streams progress, and updates on completion", async () => {
    const { runtime, snapshot, emitted, tracked, readCount } = createHarness();

    await Effect.runPromise(
      runtime.handleItem(
        "agent-1",
        "thread-1",
        "turn-1",
        {
          id: "call-1",
          type: "mcpToolCall",
          server: "google-flow",
          tool: "flow_generate_video",
          status: "inProgress",
          arguments: { prompt: "Frozen rain in megapolis", aspect: "9:16" },
        },
        false,
      ),
    );
    await Effect.runPromise(runtime.waitForOperations("thread-1", "turn-1"));

    expect(snapshot.messages).toHaveLength(1);
    const msg = snapshot.messages[0]!;
    expect(msg.itemType).toMatch(/^visual-reply:/);
    expect(msg.status).toBe("streaming");
    expect(msg.mcpApp).toMatchObject({
      serverId: "mcp-flow-1",
      serverName: "google-flow",
      toolName: "flow_generate_video",
      resourceUri: "ui://google-flow/media-widget.html",
      status: "running",
      toolInput: { prompt: "Frozen rain in megapolis", aspect: "9:16" },
    });
    expect(tracked).toHaveLength(1);
    expect(readCount.value).toBe(1);

    runtime.onDeferredToolProgress({
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-1",
      progress: { progress: 65, total: 100, message: "Rendering frames" },
    });
    expect(msg.mcpApp?.progress).toEqual({ progress: 65, total: 100, message: "Rendering frames" });

    await Effect.runPromise(
      runtime.handleItem(
        "agent-1",
        "thread-1",
        "turn-1",
        {
          id: "call-1",
          type: "mcpToolCall",
          server: "google-flow",
          tool: "flow_generate_video",
          status: "completed",
          arguments: { prompt: "Frozen rain in megapolis", aspect: "9:16" },
          result: {
            content: [{ type: "text", text: '{"status":"completed","progress":100}' }],
            structuredContent: { status: "completed", progress: 100, job_id: "flow-1" },
          },
        },
        true,
      ),
    );
    await Effect.runPromise(runtime.waitForOperations("thread-1", "turn-1"));

    expect(snapshot.messages).toHaveLength(1);
    expect(msg.status).toBe("completed");
    expect(msg.mcpApp?.status).toBe("completed");
    expect(msg.mcpApp?.toolResult).toMatchObject({
      structuredContent: { status: "completed", progress: 100, job_id: "flow-1" },
    });
    expect(emitted).toEqual(["mcp-app.added", "mcp-app.progress", "mcp-app.updated"]);
    await Effect.runPromise(runtime.dispose());
  });

  it("marks running MCP Apps as cancelled on turn interrupt", async () => {
    const { runtime, snapshot } = createHarness();
    await Effect.runPromise(
      runtime.onDeferredToolStart({
        agentId: "agent-1",
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-2",
        config: SERVER,
        toolName: "flow_generate_video",
        toolInput: { prompt: "test" },
      }),
    );
    await Effect.runPromise(runtime.waitForOperations("thread-1", "turn-1"));
    runtime.interrupt("agent-1", "thread-1", "turn-1");

    expect(snapshot.messages[0]?.status).toBe("interrupted");
    expect(snapshot.messages[0]?.mcpApp?.status).toBe("cancelled");
    await Effect.runPromise(runtime.dispose());
  });
});
