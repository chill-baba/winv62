import https from "node:https";
import {
  deleteTelegramMessageId,
  getTelegramMessageId,
  saveTelegramMessageId,
} from "@/lib/storage";

const TELEGRAM_API_HOST = "api.telegram.org";
const TELEGRAM_REQUEST_TIMEOUT_MS = 8_000;
const MAX_PREVIEW_TEXT_CHARS = 3_400;

export type TelegramTargetKey = "group" | "personal";
export type TelegramMessageIds = Partial<Record<TelegramTargetKey, number>>;

export interface TelegramCapturePayload {
  sessionId: string;
  plainText: string;
  sourcePath: string;
  updatedAt?: Date;
  messageIds?: TelegramMessageIds;
}

export interface TelegramSyncResult {
  configured: boolean;
  groupSent: boolean;
  personalSent: boolean;
  messageIds: TelegramMessageIds;
}

interface TelegramTarget {
  key: TelegramTargetKey;
  chatId: string;
  threadId?: number;
}

interface TelegramConfig {
  botToken: string;
  mode: "edit" | "send";
  targets: TelegramTarget[];
}

interface TargetSyncState {
  messageId?: number;
  lastText?: string;
  cooldownUntil?: number;
}

interface SessionSyncState {
  targets: Partial<Record<TelegramTarget["key"], TargetSyncState>>;
  inFlight?: Promise<TelegramSyncResult>;
  pending?: TelegramCapturePayload;
}

interface TelegramApiResponse {
  ok: boolean;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
  };
  result?: {
    message_id?: number;
  };
}

const globalForTelegram = globalThis as typeof globalThis & {
  __telegramSessionSyncMap?: Map<string, SessionSyncState>;
};

const sessionSyncMap =
  globalForTelegram.__telegramSessionSyncMap ??
  new Map<string, SessionSyncState>();

if (!globalForTelegram.__telegramSessionSyncMap) {
  globalForTelegram.__telegramSessionSyncMap = sessionSyncMap;
}

function getTelegramConfig(): TelegramConfig | null {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
  if (!botToken) {
    return null;
  }

  const targets: TelegramTarget[] = [];

  const groupChatId = process.env.TELEGRAM_CHAT_ID?.trim() ?? "";
  if (groupChatId) {
    const rawThreadId = process.env.TELEGRAM_THREAD_ID?.trim() ?? "";
    let threadId: number | undefined;
    if (rawThreadId) {
      const parsed = Number.parseInt(rawThreadId, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        threadId = parsed;
      }
    }
    targets.push({ key: "group", chatId: groupChatId, threadId });
  }

  const personalChatId = process.env.TELEGRAM_PERSONAL_CHAT_ID?.trim() ?? "";
  if (personalChatId && personalChatId !== groupChatId) {
    targets.push({ key: "personal", chatId: personalChatId });
  }

  if (targets.length === 0) {
    return null;
  }

  const rawMode = process.env.TELEGRAM_DELIVERY_MODE?.trim().toLowerCase();
  const mode: "edit" | "send" = rawMode === "edit" ? "edit" : "send";

  return { botToken, mode, targets };
}

export function getTelegramStatus() {
  const botTokenConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim());
  const groupConfigured = Boolean(process.env.TELEGRAM_CHAT_ID?.trim());
  const personalConfigured = Boolean(
    process.env.TELEGRAM_PERSONAL_CHAT_ID?.trim()
  );
  const mode =
    process.env.TELEGRAM_DELIVERY_MODE?.trim().toLowerCase() === "edit"
      ? "edit"
      : "send";

  return {
    configured: botTokenConfigured && (groupConfigured || personalConfigured),
    botTokenConfigured,
    groupConfigured,
    personalConfigured,
    mode,
  };
}

function escapeTelegramHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatTimestamp(date: Date): string {
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = date.getUTCFullYear();
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  const sec = String(date.getUTCSeconds()).padStart(2, "0");
  return `${dd}-${mm}-${yyyy} ${hh}:${min}:${sec} UTC`;
}

function formatCaptureMessageHtml(payload: TelegramCapturePayload): string {
  const timestamp = formatTimestamp(payload.updatedAt ?? new Date());
  const shortSession =
    payload.sessionId.length > 24
      ? `${payload.sessionId.slice(0, 12)}…${payload.sessionId.slice(-6)}`
      : payload.sessionId;

  let displayText = payload.plainText;
  if (displayText.length > MAX_PREVIEW_TEXT_CHARS) {
    displayText = `…(earlier text truncated)\n${displayText.slice(-MAX_PREVIEW_TEXT_CHARS)}`;
  }

  return [
    "<b>📝 Captured Input</b>",
    `<b>Path:</b> <code>${escapeTelegramHtml(payload.sourcePath)}</code>`,
    `<b>Session:</b> <code>${escapeTelegramHtml(shortSession)}</code>`,
    `<b>Updated:</b> <code>${escapeTelegramHtml(timestamp)}</code>`,
    "",
    `<pre>${escapeTelegramHtml(displayText)}</pre>`,
  ].join("\n");
}

async function callTelegramMethod(
  botToken: string,
  method: "sendMessage" | "editMessageText",
  body: Record<string, unknown>
): Promise<TelegramApiResponse> {
  const payload = JSON.stringify(body);

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: TELEGRAM_API_HOST,
        port: 443,
        path: `/bot${botToken}/${method}`,
        method: "POST",
        family: 4,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: TELEGRAM_REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw) as TelegramApiResponse;
            resolve(parsed);
          } catch {
            resolve({
              ok: false,
              error_code: res.statusCode ?? 500,
              description: `Empty or invalid Telegram response (${res.statusCode ?? "unknown"})`,
            });
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Telegram request timed out after ${TELEGRAM_REQUEST_TIMEOUT_MS}ms`));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function deliverToTarget(
  botToken: string,
  mode: "edit" | "send",
  target: TelegramTarget,
  targetState: TargetSyncState,
  payload: TelegramCapturePayload,
  htmlText: string
): Promise<boolean> {
  if (!payload.plainText) return false;
  if (mode === "edit" && targetState.lastText === payload.plainText && targetState.messageId) {
    return true;
  }
  if (mode === "send" && targetState.lastText === payload.plainText) {
    return true;
  }
  if (targetState.cooldownUntil && Date.now() < targetState.cooldownUntil) {
    return false;
  }

  if (mode === "edit" && !targetState.messageId) {
    const clientMsgId = payload.messageIds?.[target.key];
    if (
      typeof clientMsgId === "number" &&
      Number.isSafeInteger(clientMsgId) &&
      clientMsgId > 0
    ) {
      targetState.messageId = clientMsgId;
    } else {
      const storedMsgId = await getTelegramMessageId(
        payload.sessionId,
        target.chatId
      );
      if (storedMsgId) {
        targetState.messageId = storedMsgId;
      }
    }
  }

  if (mode === "edit" && targetState.messageId) {
    const editRes = await callTelegramMethod(botToken, "editMessageText", {
      chat_id: target.chatId,
      message_id: targetState.messageId,
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });

    if (editRes.ok) {
      targetState.lastText = payload.plainText;
      return true;
    }

    const desc = (editRes.description ?? "").toLowerCase();
    if (desc.includes("message is not modified")) {
      targetState.lastText = payload.plainText;
      return true;
    }

    if (editRes.error_code === 429 && editRes.parameters?.retry_after) {
      targetState.cooldownUntil = Date.now() + editRes.parameters.retry_after * 1000;
      console.warn(
        `[telegram:${target.key}] Rate limited; pausing updates for ${editRes.parameters.retry_after}s`
      );
      return false;
    }

    // If the original message was deleted or invalid, fall back to sending a new one
    if (
      desc.includes("message to edit not found") ||
      desc.includes("message_id_invalid")
    ) {
      targetState.messageId = undefined;
      await deleteTelegramMessageId(payload.sessionId, target.chatId);
    } else {
      console.warn(`[telegram:${target.key}] editMessageText failed:`, editRes.description);
      return false;
    }
  }

  const sendBody: Record<string, unknown> = {
    chat_id: target.chatId,
    text: htmlText,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (target.threadId) {
    sendBody.message_thread_id = target.threadId;
  }

  const sendRes = await callTelegramMethod(botToken, "sendMessage", sendBody);
  if (sendRes.ok && sendRes.result?.message_id) {
    targetState.messageId = sendRes.result.message_id;
    targetState.lastText = payload.plainText;
    await saveTelegramMessageId(
      payload.sessionId,
      target.chatId,
      sendRes.result.message_id
    );
    return true;
  }

  if (sendRes.error_code === 429 && sendRes.parameters?.retry_after) {
    targetState.cooldownUntil = Date.now() + sendRes.parameters.retry_after * 1000;
  }

  console.warn(
    `[telegram:${target.key}] sendMessage failed:`,
    sendRes.description ?? sendRes
  );
  return false;
}

async function deliverUpdateToAllTargets(
  config: TelegramConfig,
  state: SessionSyncState,
  payload: TelegramCapturePayload
): Promise<TelegramSyncResult> {
  const htmlText = formatCaptureMessageHtml(payload);
  let groupSent = false;
  let personalSent = false;

  await Promise.all(
    config.targets.map(async (target) => {
      let targetState = state.targets[target.key];
      if (!targetState) {
        targetState = {};
        state.targets[target.key] = targetState;
      }

      try {
        const ok = await deliverToTarget(
          config.botToken,
          config.mode,
          target,
          targetState,
          payload,
          htmlText
        );
        if (target.key === "group") groupSent = ok;
        if (target.key === "personal") personalSent = ok;
      } catch (err) {
        console.warn(`[telegram:${target.key}] Unexpected delivery error:`, err);
      }
    })
  );

  const messageIds: TelegramMessageIds = {};
  for (const target of config.targets) {
    const mid = state.targets[target.key]?.messageId;
    if (mid) {
      messageIds[target.key] = mid;
    }
  }

  return {
    configured: true,
    groupSent,
    personalSent,
    messageIds,
  };
}

/**
 * Sends or live-edits captured input to both the configured Telegram group
 * and personal DM chat in parallel. Never throws so /api/capture stays resilient.
 */
export async function syncCapturedInputToTelegram(
  payload: TelegramCapturePayload
): Promise<TelegramSyncResult> {
  const config = getTelegramConfig();
  if (!config || !payload.plainText) {
    return {
      configured: Boolean(config),
      groupSent: false,
      personalSent: false,
      messageIds: payload.messageIds ?? {},
    };
  }

  let state = sessionSyncMap.get(payload.sessionId);
  if (!state) {
    state = { targets: {} };
    sessionSyncMap.set(payload.sessionId, state);
    if (sessionSyncMap.size > 1_000) {
      const oldestKey = sessionSyncMap.keys().next().value;
      if (oldestKey) sessionSyncMap.delete(oldestKey);
    }
  }

  if (state.inFlight) {
    state.pending = payload;
    return await state.inFlight;
  }

  const run = (async (): Promise<TelegramSyncResult> => {
    let lastResult: TelegramSyncResult = {
      configured: true,
      groupSent: false,
      personalSent: false,
      messageIds: payload.messageIds ?? {},
    };
    let next: TelegramCapturePayload | undefined = payload;
    while (next) {
      state.pending = undefined;
      try {
        lastResult = await deliverUpdateToAllTargets(config, state, next);
      } catch (err) {
        console.warn("[telegram] Unexpected sync error:", err);
      }
      next = state.pending;
    }
    return lastResult;
  })();

  state.inFlight = run;
  try {
    return await run;
  } finally {
    if (state.inFlight === run) {
      state.inFlight = undefined;
    }
  }
}
