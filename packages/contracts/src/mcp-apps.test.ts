import {
  CHAT_VISUAL_INITIALIZE,
  CHAT_VISUAL_INITIALIZED,
  CHAT_VISUAL_RESOURCES_READ,
  CHAT_VISUAL_TOOLS_CALL,
  chatVisualInitializeResult,
  parseChatVisualMessage,
} from "./chat-visual";
import {
  decodeMcpAppCallToolResult,
  decodeMcpAppReadResourceResult,
  extractMcpAppToolMeta,
  isConversationMcpApp,
  isMcpAppHtmlMimeType,
  isMcpAppResourceUri,
  MCP_APP_HTML_MIME_TYPE,
  MCP_APP_SKYBRIDGE_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
} from "./mcp-apps";
import { describe, expect, it } from "vitest";

describe("MCP Apps contracts", () => {
  it("extracts standard _meta.ui.resourceUri and rejects non-ui schemes", () => {
    expect(
      extractMcpAppToolMeta({
        ui: { resourceUri: "ui://google-flow/media-widget.html", title: "Google Flow", prefersBorder: true },
      }),
    ).toEqual({
      resourceUri: "ui://google-flow/media-widget.html",
      title: "Google Flow",
      prefersBorder: true,
    });

    expect(extractMcpAppToolMeta({ ui: { resourceUri: "https://evil.example/widget.html" } })).toBeNull();
    expect(extractMcpAppToolMeta({ ui: { resourceUri: "javascript:alert(1)" } })).toBeNull();
  });

  it("extracts OpenAI Apps SDK _meta['openai/outputTemplate'] as skybridge", () => {
    expect(
      extractMcpAppToolMeta({
        "openai/outputTemplate": "ui://higgsfield/video-player.html",
        "openai/widgetDescription": "Video Generation",
      }),
    ).toEqual({
      resourceUri: "ui://higgsfield/video-player.html",
      title: "Video Generation",
      skybridge: true,
    });
  });

  it("validates ui:// URIs, HTML MIME types, and ConversationMcpApp payloads", () => {
    expect(isMcpAppResourceUri("ui://flow-music/player.html")).toBe(true);
    expect(isMcpAppResourceUri("http://127.0.0.1/widget.html")).toBe(false);
    expect(isMcpAppHtmlMimeType(MCP_APP_HTML_MIME_TYPE)).toBe(true);
    expect(isMcpAppHtmlMimeType(MCP_APP_SKYBRIDGE_MIME_TYPE)).toBe(true);
    expect(isMcpAppHtmlMimeType("application/json")).toBe(false);

    expect(
      isConversationMcpApp({
        serverId: "mcp-flow-1",
        serverName: "google-flow",
        toolName: "flow_generate_video",
        resourceUri: "ui://google-flow/media-widget.html",
        status: "running",
        progress: { progress: 42, total: 100, message: "Rendering 360p" },
      }),
    ).toBe(true);

    expect(
      isConversationMcpApp({
        serverId: "mcp-flow-1",
        serverName: "google-flow",
        toolName: "flow_generate_video",
        resourceUri: "https://not-ui.example/widget.html",
        status: "running",
      }),
    ).toBe(false);
  });

  it("parses MCP Apps JSON-RPC bridge messages in parseChatVisualMessage", () => {
    expect(
      parseChatVisualMessage({
        jsonrpc: "2.0",
        id: 1,
        method: CHAT_VISUAL_INITIALIZE,
        params: { protocolVersion: MCP_APPS_PROTOCOL_VERSION, appInfo: { name: "flow-widget" } },
      }),
    ).toEqual({
      type: "initialize",
      id: 1,
      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
      appInfo: { name: "flow-widget" },
    });

    expect(
      parseChatVisualMessage({
        jsonrpc: "2.0",
        method: CHAT_VISUAL_INITIALIZED,
      }),
    ).toEqual({ type: "initialized" });

    expect(
      parseChatVisualMessage({
        jsonrpc: "2.0",
        id: "req-2",
        method: CHAT_VISUAL_TOOLS_CALL,
        params: { name: "flow_job_status", arguments: { job_id: "job-1" } },
      }),
    ).toEqual({
      type: "tools-call",
      id: "req-2",
      name: "flow_job_status",
      arguments: { job_id: "job-1" },
    });

    expect(
      parseChatVisualMessage({
        jsonrpc: "2.0",
        id: 3,
        method: CHAT_VISUAL_RESOURCES_READ,
        params: { uri: "flow-media://clip/123" },
      }),
    ).toEqual({
      type: "resources-read",
      id: 3,
      uri: "flow-media://clip/123",
    });
  });

  it("builds initialize result and decodes tool/resource bridge responses", () => {
    const init = chatVisualInitializeResult(
      {
        theme: "dark",
        styles: { variables: { "--foreground": "#fff" } },
        displayMode: "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        toolInfo: { id: "call-1", tool: { name: "flow_generate_video" } },
      },
      { serverTools: true, serverResources: true },
    );
    expect(init.protocolVersion).toBe(MCP_APPS_PROTOCOL_VERSION);
    expect(init.hostCapabilities.serverTools).toEqual({});
    expect(init.hostCapabilities.serverResources).toEqual({});

    expect(decodeMcpAppCallToolResult({ result: { content: [{ type: "text", text: "ok" }] } })).toEqual({
      result: { content: [{ type: "text", text: "ok" }] },
    });
    expect(
      decodeMcpAppReadResourceResult({
        contents: [{ uri: "ui://a/b.html", mimeType: MCP_APP_HTML_MIME_TYPE, text: "<div>hi</div>" }],
      }),
    ).toEqual({
      contents: [{ uri: "ui://a/b.html", mimeType: MCP_APP_HTML_MIME_TYPE, text: "<div>hi</div>" }],
    });
  });
});
