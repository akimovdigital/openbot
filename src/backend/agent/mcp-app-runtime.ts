import { createHash } from "node:crypto";
import { chatVisualItemType } from "@openbot/contracts/chat-visual";
import type { AttachmentSummary, McpServerConfig } from "@openbot/contracts/ipc";
import {
  type ConversationMcpApp,
  type ConversationMcpAppProgress,
  extractMcpAppToolMeta,
  isMcpAppHtmlMimeType,
  MCP_APP_HTML_LIMIT,
  type McpAppResourceContent,
  type McpAppToolMeta,
} from "@openbot/contracts/mcp-apps";
import { type DynamicRecord, isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { Effect, Exit, Fiber, Result, Schema, Scope, Semaphore } from "effect";
import { newAssistantMessage } from "../conversation-snapshots";
import { causeHelpers } from "../effect-boundary";
import type { MailboxStore } from "../mailbox-store";
import { providerMcpServerName } from "../mcp-provider-shapes";
import { getRecord, getString, type ThreadItem } from "../protocol";
import type { ConversationRuntime } from "./conversation-runtime";

const META_CACHE_TTL_MS = 5 * 60_000;
const HTML_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MCP_APP_HEIGHT = 440;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface McpAppOperation {
  interrupted: boolean;
  generation: number;
  gate: Semaphore.Semaphore;
  fiber: Fiber.Fiber<void, McpAppRuntimeFailed> | null;
}

export interface McpAppGatewayPort {
  enabled(): McpServerConfig[];
  listToolMeta(config: McpServerConfig): Effect.Effect<Map<string, McpAppToolMeta>, unknown>;
  readResource(
    config: McpServerConfig,
    uri: string,
  ): Effect.Effect<{ contents: McpAppResourceContent[] } | { error: string }, unknown>;
}

export interface McpAppRuntimeHooks {
  trackItem(itemId: string, turnId: string): void;
}

export interface McpAppRuntimeOptions {
  conversation: ConversationRuntime;
  mailbox: MailboxStore;
  mcp: McpAppGatewayPort;
  hooks: McpAppRuntimeHooks;
  now?: () => number;
}

export function mcpAppMessageId(threadId: string, turnId: string, callId: string): string {
  const hash = createHash("sha256").update(`${threadId}\0${turnId}\0${callId}`).digest("hex").slice(0, 24);
  return `mcp-app:${hash}`;
}

function mcpAppFileName(serverName: string, toolName: string): string {
  const slug = `${serverName}-${toolName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 64);
  return `${slug || "mcp-app"}.html`;
}

function matchServerConfig(configs: readonly McpServerConfig[], serverName: string): McpServerConfig | null {
  const normalized = serverName.trim().toLowerCase();
  if (!normalized) return null;
  for (const config of configs) {
    const provider = providerMcpServerName(config.name).toLowerCase();
    const candidates = [config.name.toLowerCase(), provider, `openbot_${provider}`];
    if (candidates.includes(normalized)) return config;
  }
  return null;
}

function normalizeToolResult(raw: unknown): DynamicRecord | undefined {
  if (!isDynamicRecord(raw)) return undefined;
  return raw;
}

function extractResultMeta(result: unknown): McpAppToolMeta | null {
  if (!isDynamicRecord(result)) return null;
  return extractMcpAppToolMeta(result._meta);
}

function extractHtmlFromContents(contents: readonly McpAppResourceContent[]): { html: string; skybridge: boolean } | null {
  for (const item of contents) {
    if (item.mimeType && !isMcpAppHtmlMimeType(item.mimeType)) continue;
    let html: string | null = null;
    if (typeof item.text === "string" && item.text.length > 0) {
      html = item.text;
    } else if (typeof item.blob === "string" && item.blob.length > 0) {
      try {
        html = Buffer.from(item.blob, "base64").toString("utf8");
      } catch {
        html = null;
      }
    }
    if (!html || Buffer.byteLength(html, "utf8") > MCP_APP_HTML_LIMIT) continue;
    const skybridge = (item.mimeType ?? "").toLowerCase().includes("skybridge");
    return { html, skybridge };
  }
  return null;
}

export class McpAppRuntime {
  readonly #conversation: ConversationRuntime;
  readonly #mailbox: MailboxStore;
  readonly #mcp: McpAppGatewayPort;
  readonly #hooks: McpAppRuntimeHooks;
  readonly #now: () => number;
  #scope = Scope.makeUnsafe();
  readonly #operations = new Map<string, McpAppOperation>();
  readonly #interruptedTurns = new Set<string>();
  readonly #metaCache = new Map<string, CacheEntry<Map<string, McpAppToolMeta>>>();
  readonly #htmlCache = new Map<string, CacheEntry<{ html: string; skybridge: boolean }>>();

  constructor(options: McpAppRuntimeOptions) {
    this.#conversation = options.conversation;
    this.#mailbox = options.mailbox;
    this.#mcp = options.mcp;
    this.#hooks = options.hooks;
    this.#now = options.now ?? (() => Date.now());
  }

  invalidateServer(serverId: string): void {
    this.#metaCache.delete(serverId);
    for (const key of this.#htmlCache.keys()) {
      if (key.startsWith(`${serverId}\0`)) this.#htmlCache.delete(key);
    }
  }

  /**
   * Observes provider-native `mcpToolCall` items from TurnLifecycle.
   * Non-blocking: forks work per call ID into the runtime scope.
   */
  readonly handleItem = Effect.fn("McpAppRuntime.handleItem")(function* (
    this: McpAppRuntime,
    agentId: string,
    threadId: string,
    turnId: string,
    item: ThreadItem,
    completed: boolean,
  ) {
    if (item.type !== "mcpToolCall" || !isString(item.id)) return false;
    const serverName = getString(item, "server");
    const toolName = getString(item, "tool");
    if (!serverName || !toolName) return false;
    const config = matchServerConfig(this.#mcp.enabled(), serverName);
    if (!config) return false;

    const args = getRecord(item, "arguments") ?? {};
    const result = completed ? normalizeToolResult(item.result) : undefined;
    const isError = completed && (item.status === "failed" || Boolean(item.error) || result?.isError === true);
    const callId = item.id;

    return yield* this.#scheduleUpdate({
      agentId,
      threadId,
      turnId,
      callId,
      config,
      toolName,
      toolInput: args,
      ...(result !== undefined ? { toolResult: result } : {}),
      status: completed ? (isError ? "failed" : "completed") : "running",
    });
  }).bind(this);

  /**
   * Called from OpenBotToolRouter when a hidden/lazy MCP tool starts executing.
   */
  readonly onDeferredToolStart = Effect.fn("McpAppRuntime.onDeferredToolStart")(function* (
    this: McpAppRuntime,
    input: {
      agentId: string;
      threadId: string;
      turnId: string;
      callId: string;
      config: McpServerConfig;
      toolName: string;
      toolInput: DynamicRecord;
    },
  ) {
    yield* this.#scheduleUpdate({
      ...input,
      status: "running",
    });
  }).bind(this);

  /**
   * Called from OpenBotToolRouter when an MCP tool streams notifications/progress.
   */
  onDeferredToolProgress(input: {
    agentId: string;
    threadId: string;
    turnId: string;
    callId: string;
    progress: ConversationMcpAppProgress;
  }): void {
    const snapshot = this.#conversation.ensureSnapshot(input.agentId, input.threadId);
    const snapshotThreadId = snapshot.threadId ?? input.threadId;
    const messageId = mcpAppMessageId(snapshotThreadId, input.turnId, input.callId);
    const message = snapshot.messages.find((candidate) => candidate.id === messageId);
    if (!message?.mcpApp) return;
    message.mcpApp = { ...message.mcpApp, progress: input.progress };
    this.#conversation.emitConversation(snapshot, "mcp-app.progress", {
      turnId: input.turnId,
      messageId,
      progress: input.progress,
    });
  }

  /**
   * Called from OpenBotToolRouter when a hidden/lazy MCP tool finishes executing.
   */
  readonly onDeferredToolComplete = Effect.fn("McpAppRuntime.onDeferredToolComplete")(function* (
    this: McpAppRuntime,
    input: {
      agentId: string;
      threadId: string;
      turnId: string;
      callId: string;
      config: McpServerConfig;
      toolName: string;
      toolInput: DynamicRecord;
      toolResult?: DynamicRecord | undefined;
      failed?: boolean | undefined;
    },
  ) {
    yield* this.#scheduleUpdate({
      agentId: input.agentId,
      threadId: input.threadId,
      turnId: input.turnId,
      callId: input.callId,
      config: input.config,
      toolName: input.toolName,
      toolInput: input.toolInput,
      ...(input.toolResult !== undefined ? { toolResult: input.toolResult } : {}),
      status: input.failed ? "failed" : "completed",
    });
  }).bind(this);

  interrupt(agentId: string, threadId: string, turnId: string): void {
    this.#interruptedTurns.add(`${threadId}:${turnId}`);
    for (const [key, operation] of this.#operations) {
      if (!key.startsWith(`${threadId}:${turnId}:`)) continue;
      operation.interrupted = true;
    }
    const snapshot = this.#conversation.ensureSnapshot(agentId, threadId);
    let changed = false;
    for (const message of snapshot.messages) {
      if (message.turnId !== turnId || !message.mcpApp || message.mcpApp.status !== "running") continue;
      message.status = "interrupted";
      message.mcpApp = { ...message.mcpApp, status: "cancelled" };
      changed = true;
    }
    if (changed) this.#conversation.emitConversation(snapshot, "mcp-app.cancelled", { turnId });
  }

  readonly waitForOperations = Effect.fn("McpAppRuntime.waitForOperations")(function* (
    this: McpAppRuntime,
    threadId: string,
    turnId: string,
  ) {
    const entries = [...this.#operations.entries()].filter(([key]) => key.startsWith(`${threadId}:${turnId}:`));
    const fibers = entries
      .map(([, op]) => op.fiber)
      .filter((fiber): fiber is Fiber.Fiber<void, McpAppRuntimeFailed> => fiber !== null);
    yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber).pipe(Effect.ignore), {
      concurrency: "unbounded",
      discard: true,
    });
    for (const [key] of entries) this.#operations.delete(key);
    this.#interruptedTurns.delete(`${threadId}:${turnId}`);
  }, Effect.uninterruptible).bind(this);

  pendingOperations(): Effect.Effect<void, McpAppRuntimeFailed>[] {
    return [...this.#operations.values()]
      .map((op) => op.fiber)
      .filter((fiber): fiber is Fiber.Fiber<void, McpAppRuntimeFailed> => fiber !== null)
      .map(Fiber.join);
  }

  readonly dispose = Effect.fn("McpAppRuntime.dispose")(function* (this: McpAppRuntime) {
    yield* Scope.close(this.#scope, Exit.void);
    this.#scope = Scope.makeUnsafe();
    this.#operations.clear();
    this.#interruptedTurns.clear();
    this.#metaCache.clear();
    this.#htmlCache.clear();
  }).bind(this);

  readonly #scheduleUpdate = Effect.fn("McpAppRuntime.scheduleUpdate")(function* (
    this: McpAppRuntime,
    update: {
      agentId: string;
      threadId: string;
      turnId: string;
      callId: string;
      config: McpServerConfig;
      toolName: string;
      toolInput: DynamicRecord;
      toolResult?: DynamicRecord | undefined;
      status: ConversationMcpApp["status"];
    },
  ) {
    const operationKey = `${update.threadId}:${update.turnId}:${update.callId}`;
    const state = this.#operations.get(operationKey) ?? {
      interrupted: this.#interruptedTurns.has(`${update.threadId}:${update.turnId}`),
      generation: 0,
      gate: Semaphore.makeUnsafe(1),
      fiber: null,
    };
    state.interrupted ||= this.#interruptedTurns.has(`${update.threadId}:${update.turnId}`);
    const generation = state.generation + 1;
    state.generation = generation;
    this.#operations.set(operationKey, state);
    state.fiber = yield* state.gate
      .withPermits(1)(
        Effect.gen({ self: this }, function* () {
          if (state.generation !== generation) return;
          yield* this.#applyUpdate(update, state);
        }).pipe(Effect.catch(() => Effect.void)),
      )
      .pipe(Effect.forkIn(this.#scope, { startImmediately: true }));
    return true;
  });

  readonly #toolMeta = Effect.fn("McpAppRuntime.toolMeta")(function* (
    this: McpAppRuntime,
    config: McpServerConfig,
    toolName: string,
    toolResult?: DynamicRecord,
  ) {
    const fromResult = extractResultMeta(toolResult);
    if (fromResult) return fromResult;

    const now = this.#now();
    const cached = this.#metaCache.get(config.id);
    if (cached && cached.expiresAt > now) {
      return cached.value.get(toolName) ?? null;
    }
    const fetched = yield* Effect.result(this.#mcp.listToolMeta(config));
    if (Result.isFailure(fetched)) return null;
    this.#metaCache.set(config.id, { value: fetched.success, expiresAt: now + META_CACHE_TTL_MS });
    return fetched.success.get(toolName) ?? null;
  });

  readonly #resourceHtml = Effect.fn("McpAppRuntime.resourceHtml")(function* (
    this: McpAppRuntime,
    config: McpServerConfig,
    resourceUri: string,
  ) {
    const key = `${config.id}\0${resourceUri}`;
    const now = this.#now();
    const cached = this.#htmlCache.get(key);
    if (cached && cached.expiresAt > now) return cached.value;
    const read = yield* Effect.result(this.#mcp.readResource(config, resourceUri));
    if (Result.isFailure(read) || "error" in read.success) return null;
    const extracted = extractHtmlFromContents(read.success.contents);
    if (!extracted) return null;
    this.#htmlCache.set(key, { value: extracted, expiresAt: now + HTML_CACHE_TTL_MS });
    return extracted;
  });

  readonly #applyUpdate = Effect.fn("McpAppRuntime.applyUpdate")(function* (
    this: McpAppRuntime,
    update: {
      agentId: string;
      threadId: string;
      turnId: string;
      callId: string;
      config: McpServerConfig;
      toolName: string;
      toolInput: DynamicRecord;
      toolResult?: DynamicRecord | undefined;
      status: ConversationMcpApp["status"];
    },
    operation: McpAppOperation,
  ) {
    const meta = yield* this.#toolMeta(update.config, update.toolName, update.toolResult);
    if (!meta) return;

    const snapshot = this.#conversation.ensureSnapshot(update.agentId, update.threadId);
    const snapshotThreadId = snapshot.threadId ?? update.threadId;
    const messageId = mcpAppMessageId(snapshotThreadId, update.turnId, update.callId);
    let message = snapshot.messages.find((candidate) => candidate.id === messageId);

    if (!message) {
      const widget = yield* this.#resourceHtml(update.config, meta.resourceUri);
      if (!widget) return;
      const attachment: AttachmentSummary = yield* this.#mailbox
        .storeGeneratedAttachment({
          bytes: new TextEncoder().encode(widget.html),
          name: mcpAppFileName(update.config.name, update.toolName),
          mimeType: "text/html",
          ownerAgentId: update.agentId,
          ownerThreadId: snapshot.threadId,
        })
        .pipe(toMcpAppRuntimeFailed);
      message = newAssistantMessage(messageId, update.turnId);
      message.text = meta.title ?? `${update.config.name}: ${update.toolName}`;
      message.itemType = chatVisualItemType(DEFAULT_MCP_APP_HEIGHT);
      message.attachments = [attachment];
      message.mcpApp = {
        serverId: update.config.id,
        serverName: update.config.name,
        toolName: update.toolName,
        resourceUri: meta.resourceUri,
        toolCallId: update.callId,
        toolInput: update.toolInput,
        ...(update.toolResult !== undefined ? { toolResult: update.toolResult } : {}),
        status: operation.interrupted && update.status === "running" ? "cancelled" : update.status,
        ...(meta.skybridge || widget.skybridge ? { skybridge: true } : {}),
      };
      message.status =
        message.mcpApp.status === "running"
          ? "streaming"
          : message.mcpApp.status === "failed"
            ? "failed"
            : message.mcpApp.status === "cancelled"
              ? "interrupted"
              : "completed";
      snapshot.messages.push(message);
      this.#hooks.trackItem(messageId, update.turnId);
      this.#conversation.emitConversation(snapshot, "mcp-app.added", {
        turnId: update.turnId,
        messageId,
        serverId: update.config.id,
        toolName: update.toolName,
        resourceUri: meta.resourceUri,
      });
      return;
    }

    const previous = message.mcpApp;
    const nextStatus = operation.interrupted && update.status === "running" ? "cancelled" : update.status;
    message.mcpApp = {
      serverId: previous?.serverId ?? update.config.id,
      serverName: previous?.serverName ?? update.config.name,
      toolName: previous?.toolName ?? update.toolName,
      resourceUri: previous?.resourceUri ?? meta.resourceUri,
      toolCallId: previous?.toolCallId ?? update.callId,
      toolInput: update.toolInput ?? previous?.toolInput,
      ...(update.toolResult !== undefined
        ? { toolResult: update.toolResult }
        : previous?.toolResult !== undefined
          ? { toolResult: previous.toolResult }
          : {}),
      ...(previous?.progress !== undefined ? { progress: previous.progress } : {}),
      status: nextStatus,
      ...(previous?.skybridge || meta.skybridge ? { skybridge: true } : {}),
    };
    message.status =
      nextStatus === "running"
        ? "streaming"
        : nextStatus === "failed"
          ? "failed"
          : nextStatus === "cancelled"
            ? "interrupted"
            : "completed";
    this.#conversation.emitConversation(snapshot, "mcp-app.updated", {
      turnId: update.turnId,
      messageId,
      status: nextStatus,
    });
  });
}

export class McpAppRuntimeFailed extends Schema.TaggedError<McpAppRuntimeFailed>()("McpAppRuntimeFailed", {
  cause: Schema.Defect(),
}) {}

const { rewrap: toMcpAppRuntimeFailed } = causeHelpers(McpAppRuntimeFailed);
