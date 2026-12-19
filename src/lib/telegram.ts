import https from "node:https";
import {
  deleteTelegramMessageId,
  getTelegramMessageId,
  saveTelegramMessageId,
} from "@/lib/storage";

const TELEGRAM_API_HOST = "api.telegram.org";
const TELEGRAM_REQUEST_TIMEOUT_MS = 8_000;
const MAX_PREVIEW_TEXT_CHARS = 3_400;
const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [400, 1_000];

export type TelegramTargetKey = "group" | "personal";
export type TelegramMessageIds = Partial<Record<TelegramTargetKey, number>>;

export interface TelegramCapturePayload {
  sessionId: string;
  plainText: string;
  sourcePath: string;
  updatedAt?: Date;
  messageIds?: TelegramMessageIds;
  onlyTargets?: TelegramTargetKey[];
}

export interface TelegramSyncResult {
  configured: boolean;
  groupConfigured: boolean;
  personalConfigured: boolean;
  groupSent: boolean;
  personalSent: boolean;
  allSent: boolean;
  messageIds: TelegramMessageIds;
  errors?: Partial<Record<TelegramTargetKey, string>>;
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

function formatCaptureMessagePlain(payload: TelegramCapturePayload): string {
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
    "📝 Captured Input",
    `Path: ${payload.sourcePath}`,
    `Session: ${shortSession}`,
    `Updated: ${timestamp}`,
    "",
    displayText,
  ].join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

interface TargetDeliveryOutcome {
  ok: boolean;
  error?: string;
}

function isParseModeError(res: TelegramApiResponse): boolean {
  const desc = (res.description ?? "").toLowerCase();
  return (
    res.error_code === 400 &&
    (desc.includes("parse") || desc.includes("entities") || desc.includes("tag"))
  );
}

function isPermanentTelegramError(res: TelegramApiResponse): boolean {
  if (res.error_code === 401 || res.error_code === 403 || res.error_code === 404) {
    return true;
  }
  const desc = (res.description ?? "").toLowerCase();
  return (
    res.error_code === 400 &&
    (desc.includes("chat not found") ||
      desc.includes("user is deactivated") ||
      desc.includes("bot was blocked") ||
      desc.includes("have no rights"))
  );
}

async function deliverToTargetOnce(
  botToken: string,
  mode: "edit" | "send",
  target: TelegramTarget,
  targetState: TargetSyncState,
  payload: TelegramCapturePayload,
  htmlText: string,
  plainFallbackText: string
): Promise<{ ok: boolean; retryable: boolean; retryAfterMs?: number; error?: string }> {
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
    let editRes = await callTelegramMethod(botToken, "editMessageText", {
      chat_id: target.chatId,
      message_id: targetState.messageId,
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });

    if (!editRes.ok && isParseModeError(editRes)) {
      editRes = await callTelegramMethod(botToken, "editMessageText", {
        chat_id: target.chatId,
        message_id: targetState.messageId,
        text: plainFallbackText,
        disable_web_page_preview: true,
      });
    }

    if (editRes.ok) {
      targetState.lastText = payload.plainText;
      return { ok: true, retryable: false };
    }

    const desc = (editRes.description ?? "").toLowerCase();
    if (desc.includes("message is not modified")) {
      targetState.lastText = payload.plainText;
      return { ok: true, retryable: false };
    }

    if (editRes.error_code === 429 && editRes.parameters?.retry_after) {
      const retryAfterMs = editRes.parameters.retry_after * 1000;
      targetState.cooldownUntil = Date.now() + retryAfterMs;
      return {
        ok: false,
        retryable: editRes.parameters.retry_after <= 3,
        retryAfterMs,
        error: `Rate limited (${editRes.parameters.retry_after}s)`,
      };
    }

    if (
      desc.includes("message to edit not found") ||
      desc.includes("message_id_invalid")
    ) {
      targetState.messageId = undefined;
      await deleteTelegramMessageId(payload.sessionId, target.chatId);
    } else {
      return {
        ok: false,
        retryable: !isPermanentTelegramError(editRes),
        error: editRes.description ?? `HTTP ${editRes.error_code ?? "error"}`,
      };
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

  let sendRes = await callTelegramMethod(botToken, "sendMessage", sendBody);

  if (!sendRes.ok && isParseModeError(sendRes)) {
    const plainBody: Record<string, unknown> = {
      chat_id: target.chatId,
      text: plainFallbackText,
      disable_web_page_preview: true,
    };
    if (target.threadId) {
      plainBody.message_thread_id = target.threadId;
    }
    sendRes = await callTelegramMethod(botToken, "sendMessage", plainBody);
  }

  if (sendRes.ok && sendRes.result?.message_id) {
    targetState.messageId = sendRes.result.message_id;
    targetState.lastText = payload.plainText;
    await saveTelegramMessageId(
      payload.sessionId,
      target.chatId,
      sendRes.result.message_id
    );
    return { ok: true, retryable: false };
  }

  if (sendRes.error_code === 429 && sendRes.parameters?.retry_after) {
    const retryAfterMs = sendRes.parameters.retry_after * 1000;
    targetState.cooldownUntil = Date.now() + retryAfterMs;
    return {
      ok: false,
      retryable: sendRes.parameters.retry_after <= 3,
      retryAfterMs,
      error: `Rate limited (${sendRes.parameters.retry_after}s)`,
    };
  }

  return {
    ok: false,
    retryable: !isPermanentTelegramError(sendRes),
    error: sendRes.description ?? `HTTP ${sendRes.error_code ?? "error"}`,
  };
}

async function deliverToTarget(
  botToken: string,
  mode: "edit" | "send",
  target: TelegramTarget,
  targetState: TargetSyncState,
  payload: TelegramCapturePayload,
  htmlText: string,
  plainFallbackText: string
): Promise<TargetDeliveryOutcome> {
  if (!payload.plainText) {
    return { ok: false, error: "Empty payload" };
  }
  if (mode === "edit" && targetState.lastText === payload.plainText && targetState.messageId) {
    return { ok: true };
  }
  if (mode === "send" && targetState.lastText === payload.plainText) {
    return { ok: true };
  }
  if (targetState.cooldownUntil && Date.now() < targetState.cooldownUntil) {
    return { ok: false, error: "Rate limit cooldown active" };
  }

  let lastError = "Unknown Telegram delivery error";

  for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt++) {
    try {
      const outcome = await deliverToTargetOnce(
        botToken,
        mode,
        target,
        targetState,
        payload,
        htmlText,
        plainFallbackText
      );
      if (outcome.ok) {
        return { ok: true };
      }
      lastError = outcome.error ?? lastError;
      if (!outcome.retryable || attempt === MAX_DELIVERY_ATTEMPTS) {
        break;
      }
      const waitMs =
        outcome.retryAfterMs !== undefined
          ? outcome.retryAfterMs + 150
          : RETRY_DELAYS_MS[attempt - 1] ?? 1_000;
      await sleep(waitMs);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === MAX_DELIVERY_ATTEMPTS) {
        break;
      }
      await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 1_000);
    }
  }

  console.warn(`[telegram:${target.key}] Delivery failed after retries:`, lastError);
  return { ok: false, error: lastError };
}

export async function sendTelegramFailureAlert(params: {
  sessionId: string;
  sourcePath: string;
  plainText?: string;
  failedTargets: TelegramTargetKey[];
  reason?: string;
}): Promise<boolean> {
  const config = getTelegramConfig();
  if (!config) return false;

  const shortSession =
    params.sessionId.length > 24
      ? `${params.sessionId.slice(0, 12)}…${params.sessionId.slice(-6)}`
      : params.sessionId;
  const preview = params.plainText
    ? params.plainText.slice(-500)
    : "(no text)";

  const alertText = [
    "⚠️ Failed to send data on Telegram",
    `Path: ${params.sourcePath}`,
    `Session: ${shortSession}`,
    `Failed targets: ${params.failedTargets.join(", ") || "unknown"}`,
    params.reason ? `Reason: ${params.reason}` : "",
    "",
    `Data preview:\n${preview}`,
  ]
    .filter(Boolean)
    .join("\n");

  let anyAlertSent = false;
  await Promise.all(
    config.targets.map(async (target) => {
      try {
        const body: Record<string, unknown> = {
          chat_id: target.chatId,
          text: alertText,
          disable_web_page_preview: true,
        };
        if (target.threadId) {
          body.message_thread_id = target.threadId;
        }
        const res = await callTelegramMethod(config.botToken, "sendMessage", body);
        if (res.ok) {
          anyAlertSent = true;
        }
      } catch {
        // Best-effort alert
      }
    })
  );

  return anyAlertSent;
}

async function deliverUpdateToAllTargets(
  config: TelegramConfig,
  state: SessionSyncState,
  payload: TelegramCapturePayload
): Promise<TelegramSyncResult> {
  const htmlText = formatCaptureMessageHtml(payload);
  const plainFallbackText = formatCaptureMessagePlain(payload);

  const groupConfigured = config.targets.some((t) => t.key === "group");
  const personalConfigured = config.targets.some((t) => t.key === "personal");

  const activeTargets =
    payload.onlyTargets && payload.onlyTargets.length > 0
      ? config.targets.filter((t) => payload.onlyTargets?.includes(t.key))
      : config.targets;

  let groupSent = false;
  let personalSent = false;
  const errors: Partial<Record<TelegramTargetKey, string>> = {};
  const failedTargets: TelegramTargetKey[] = [];

  await Promise.all(
    activeTargets.map(async (target) => {
      let targetState = state.targets[target.key];
      if (!targetState) {
        targetState = {};
        state.targets[target.key] = targetState;
      }

      const outcome = await deliverToTarget(
        config.botToken,
        config.mode,
        target,
        targetState,
        payload,
        htmlText,
        plainFallbackText
      );
      if (outcome.ok) {
        if (target.key === "group") groupSent = true;
        if (target.key === "personal") personalSent = true;
      } else {
        failedTargets.push(target.key);
        if (outcome.error) {
          errors[target.key] = outcome.error;
        }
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

  const allSent = failedTargets.length === 0 && activeTargets.length > 0;

  // If one or more targets failed after retries, notify reachable Telegram chats immediately
  if (failedTargets.length > 0 && (groupSent || personalSent)) {
    const reason = failedTargets
      .map((k) => `${k}: ${errors[k] ?? "failed"}`)
      .join("; ");
    await sendTelegramFailureAlert({
      sessionId: payload.sessionId,
      sourcePath: payload.sourcePath,
      plainText: payload.plainText,
      failedTargets,
      reason,
    });
  }

  return {
    configured: true,
    groupConfigured,
    personalConfigured,
    groupSent,
    personalSent,
    allSent,
    messageIds,
    ...(failedTargets.length > 0 ? { errors } : {}),
  };
}

/**
 * Sends or live-edits captured input to both the configured Telegram group
 * and personal DM chat in parallel with automatic retries. Never throws so
 * /api/capture stays resilient.
 */
export async function syncCapturedInputToTelegram(
  payload: TelegramCapturePayload
): Promise<TelegramSyncResult> {
  const config = getTelegramConfig();
  const groupConfigured = Boolean(
    config?.targets.some((t) => t.key === "group")
  );
  const personalConfigured = Boolean(
    config?.targets.some((t) => t.key === "personal")
  );

  if (!config || !payload.plainText) {
    return {
      configured: Boolean(config),
      groupConfigured,
      personalConfigured,
      groupSent: false,
      personalSent: false,
      allSent: false,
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
      groupConfigured,
      personalConfigured,
      groupSent: false,
      personalSent: false,
      allSent: false,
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
