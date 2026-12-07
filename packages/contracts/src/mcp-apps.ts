import { INPUT_LIMITS } from "./input-limits";
import { isBoundedString, isIdentifier } from "./ipc-bounded-values";
import { type DynamicRecord, isBoolean, isDynamicRecord, isNumber, isOneOf, isString } from "./runtime-values";

export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26";
export const MCP_APP_HTML_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_SKYBRIDGE_MIME_TYPE = "text/html+skybridge";

export const MCP_APP_RESOURCE_URI_LIMIT = 2_048;
export const MCP_APP_TOOL_NAME_LIMIT = 256;
export const MCP_APP_HTML_LIMIT = 2 * 1024 * 1024;
export const MCP_APP_RESOURCE_LIMIT = 16 * 1024 * 1024;
export const MCP_APP_STATUSES = ["running", "completed", "failed", "cancelled"] as const;

export type ConversationMcpAppStatus = (typeof MCP_APP_STATUSES)[number];

export interface McpAppCspMeta {
  connectDomains?: readonly string[] | undefined;
  resourceDomains?: readonly string[] | undefined;
  frameDomains?: readonly string[] | undefined;
  baseUriDomains?: readonly string[] | undefined;
}

export interface McpAppToolMeta {
  resourceUri: string;
  prefersBorder?: boolean | undefined;
  title?: string | undefined;
  skybridge?: boolean | undefined;
  csp?: McpAppCspMeta | undefined;
}

export interface ConversationMcpAppProgress {
  progress: number;
  total?: number | undefined;
  message?: string | undefined;
}

export interface ConversationMcpApp {
  serverId: string;
  serverName: string;
  toolName: string;
  resourceUri: string;
  toolCallId?: string | undefined;
  toolInput?: DynamicRecord | undefined;
  toolResult?: DynamicRecord | undefined;
  progress?: ConversationMcpAppProgress | undefined;
  status: ConversationMcpAppStatus;
  skybridge?: boolean | undefined;
}

export interface McpAppCallToolInput {
  mcpServerId: string;
  toolName: string;
  arguments?: DynamicRecord | undefined;
}

export interface McpAppCallToolResult {
  result?: DynamicRecord | undefined;
  error?: string | undefined;
}

export interface McpAppResourceContent {
  uri: string;
  mimeType?: string | undefined;
  text?: string | undefined;
  blob?: string | undefined;
}

export interface McpAppReadResourceInput {
  mcpServerId: string;
  uri: string;
}

export interface McpAppReadResourceResult {
  contents?: McpAppResourceContent[] | undefined;
  error?: string | undefined;
}

export function isMcpAppResourceUri(value: unknown): value is string {
  if (!isBoundedString(value, MCP_APP_RESOURCE_URI_LIMIT) || !value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "ui:";
  } catch {
    return false;
  }
}

export function isMcpAppHtmlMimeType(mimeType: string | null | undefined): boolean {
  if (!mimeType) return false;
  const normalized = mimeType.trim().toLowerCase();
  const base = (normalized.split(";", 1)[0] ?? "").trim();
  return base === "text/html" || base === "text/html+skybridge";
}

function domainList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 64) return undefined;
  const domains = value.filter((item): item is string => isBoundedString(item, 256) && item.length > 0);
  return domains.length > 0 ? domains : undefined;
}

function extractCsp(value: unknown): McpAppCspMeta | undefined {
  if (!isDynamicRecord(value)) return undefined;
  const connectDomains = domainList(value.connectDomains ?? value.connect_domains);
  const resourceDomains = domainList(value.resourceDomains ?? value.resource_domains);
  const frameDomains = domainList(value.frameDomains ?? value.frame_domains);
  const baseUriDomains = domainList(value.baseUriDomains ?? value.base_uri_domains);
  if (!connectDomains && !resourceDomains && !frameDomains && !baseUriDomains) return undefined;
  return {
    ...(connectDomains ? { connectDomains } : {}),
    ...(resourceDomains ? { resourceDomains } : {}),
    ...(frameDomains ? { frameDomains } : {}),
    ...(baseUriDomains ? { baseUriDomains } : {}),
  };
}

/**
 * Extracts MCP Apps (`_meta.ui.resourceUri`) or OpenAI Apps SDK
 * (`_meta["openai/outputTemplate"]`) widget metadata from a tool definition
 * or tool call result `_meta` object.
 */
export function extractMcpAppToolMeta(meta: unknown): McpAppToolMeta | null {
  if (!isDynamicRecord(meta)) return null;
  const ui = isDynamicRecord(meta.ui) ? meta.ui : null;
  const standardUri = ui?.resourceUri ?? meta["ui/resourceUri"];
  if (isMcpAppResourceUri(standardUri)) {
    const csp = extractCsp(ui?.csp);
    const title = isBoundedString(ui?.title, 200) && ui.title.trim() ? ui.title.trim() : undefined;
    const prefersBorder = isBoolean(ui?.prefersBorder) ? ui.prefersBorder : undefined;
    return {
      resourceUri: standardUri,
      ...(prefersBorder !== undefined ? { prefersBorder } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(csp !== undefined ? { csp } : {}),
    };
  }
  const openaiUri = meta["openai/outputTemplate"];
  if (isMcpAppResourceUri(openaiUri)) {
    const csp = extractCsp(meta["openai/widgetCSP"]);
    const title =
      isBoundedString(meta["openai/widgetDescription"], 200) && meta["openai/widgetDescription"].trim()
        ? meta["openai/widgetDescription"].trim()
        : undefined;
    const prefersBorder = isBoolean(meta["openai/widgetPrefersBorder"]) ? meta["openai/widgetPrefersBorder"] : undefined;
    return {
      resourceUri: openaiUri,
      skybridge: true,
      ...(prefersBorder !== undefined ? { prefersBorder } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(csp !== undefined ? { csp } : {}),
    };
  }
  return null;
}

export function isConversationMcpAppProgress(value: unknown): value is ConversationMcpAppProgress {
  if (!isDynamicRecord(value)) return false;
  if (!isNumber(value.progress) || !Number.isFinite(value.progress)) return false;
  if (value.total !== undefined && (!isNumber(value.total) || !Number.isFinite(value.total) || value.total < 0)) {
    return false;
  }
  if (value.message !== undefined && !isBoundedString(value.message, 500)) return false;
  return true;
}

export function isConversationMcpApp(value: unknown): value is ConversationMcpApp {
  if (!isDynamicRecord(value)) return false;
  return (
    isIdentifier(value.serverId) &&
    isBoundedString(value.serverName, INPUT_LIMITS.mcpServerName) &&
    isBoundedString(value.toolName, MCP_APP_TOOL_NAME_LIMIT) &&
    value.toolName.length > 0 &&
    isMcpAppResourceUri(value.resourceUri) &&
    isOneOf(MCP_APP_STATUSES, value.status) &&
    (value.toolCallId === undefined || isIdentifier(value.toolCallId)) &&
    (value.toolInput === undefined || isDynamicRecord(value.toolInput)) &&
    (value.toolResult === undefined || isDynamicRecord(value.toolResult)) &&
    (value.progress === undefined || isConversationMcpAppProgress(value.progress)) &&
    (value.skybridge === undefined || isBoolean(value.skybridge))
  );
}

export function decodeMcpAppCallToolResult(value: unknown): McpAppCallToolResult {
  if (!isDynamicRecord(value)) throw new Error("Invalid MCP app tool call result.");
  const result = value.result === undefined ? undefined : isDynamicRecord(value.result) ? value.result : undefined;
  const error = value.error === undefined ? undefined : isString(value.error) ? value.error : undefined;
  if (value.result !== undefined && result === undefined) throw new Error("Invalid MCP app tool result payload.");
  if (value.error !== undefined && error === undefined) throw new Error("Invalid MCP app tool error.");
  return {
    ...(result !== undefined ? { result } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function decodeMcpAppReadResourceResult(value: unknown): McpAppReadResourceResult {
  if (!isDynamicRecord(value)) throw new Error("Invalid MCP app resource result.");
  const error = value.error === undefined ? undefined : isString(value.error) ? value.error : undefined;
  if (value.error !== undefined && error === undefined) throw new Error("Invalid MCP app resource error.");
  let contents: McpAppResourceContent[] | undefined;
  if (value.contents !== undefined) {
    if (!Array.isArray(value.contents)) throw new Error("Invalid MCP app resource contents.");
    contents = [];
    for (const item of value.contents) {
      if (!isDynamicRecord(item) || !isBoundedString(item.uri, MCP_APP_RESOURCE_URI_LIMIT)) {
        throw new Error("Invalid MCP app resource item.");
      }
      if (item.mimeType !== undefined && !isBoundedString(item.mimeType, 256)) {
        throw new Error("Invalid MCP app resource mimeType.");
      }
      if (item.text !== undefined && !isString(item.text)) throw new Error("Invalid MCP app resource text.");
      if (item.blob !== undefined && !isString(item.blob)) throw new Error("Invalid MCP app resource blob.");
      contents.push({
        uri: item.uri,
        ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
        ...(item.text !== undefined ? { text: item.text } : {}),
        ...(item.blob !== undefined ? { blob: item.blob } : {}),
      });
    }
  }
  return {
    ...(contents !== undefined ? { contents } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}
