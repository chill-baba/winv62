const STORAGE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const STORAGE_TIMEOUT_MS = 4_000;

interface StorageConfig {
  url: string;
  token: string;
}

function getStorageConfig(): StorageConfig | null {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ??
    process.env.KV_REST_API_URL ??
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const token = (
    process.env.UPSTASH_REDIS_REST_TOKEN ??
    process.env.KV_REST_API_TOKEN ??
    ""
  ).trim();

  if (!url || !token) {
    return null;
  }

  return { url, token };
}

export function isStorageConfigured(): boolean {
  return getStorageConfig() !== null;
}

async function runRedisCommand<T = unknown>(
  command: Array<string | number>
): Promise<T | null> {
  const config = getStorageConfig();
  if (!config) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STORAGE_TIMEOUT_MS);

  try {
    const res = await fetch(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: controller.signal,
      cache: "no-store",
    });

    if (!res.ok) {
      console.warn(`[storage] Redis REST error (${res.status})`);
      return null;
    }

    const data = (await res.json()) as { result?: T; error?: string };
    if (data.error) {
      console.warn("[storage] Redis command error:", data.error);
      return null;
    }

    return data.result ?? null;
  } catch (err) {
    console.warn("[storage] Redis request failed:", err);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export interface StoredDeliveryStatus {
  groupSent: boolean;
  personalSent: boolean;
  allSent: boolean;
  lastError?: string;
}

export interface StoredCaptureSession {
  plainText: string;
  sourcePath: string;
  updatedAt: string;
  deliveryStatus?: StoredDeliveryStatus;
}

export async function getCapturedSession(
  sessionId: string
): Promise<StoredCaptureSession | null> {
  if (!isStorageConfigured()) return null;
  const raw = await runRedisCommand<string | null>([
    "GET",
    `capture:${sessionId}`,
  ]);
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as StoredCaptureSession;
  } catch {
    return null;
  }
}

export async function saveCapturedSession(
  sessionId: string,
  data: StoredCaptureSession
): Promise<void> {
  if (!isStorageConfigured()) return;
  await runRedisCommand([
    "SET",
    `capture:${sessionId}`,
    JSON.stringify(data),
    "EX",
    STORAGE_TTL_SECONDS,
  ]);
}

export async function saveFailedCapture(
  sessionId: string,
  data: StoredCaptureSession
): Promise<void> {
  if (!isStorageConfigured()) return;
  await runRedisCommand([
    "SET",
    `capture_failed:${sessionId}`,
    JSON.stringify(data),
    "EX",
    STORAGE_TTL_SECONDS,
  ]);
}

export async function deleteFailedCapture(sessionId: string): Promise<void> {
  if (!isStorageConfigured()) return;
  await runRedisCommand(["DEL", `capture_failed:${sessionId}`]);
}

export async function getTelegramMessageId(
  sessionId: string,
  chatId: string
): Promise<number | undefined> {
  if (!isStorageConfigured()) return undefined;
  const raw = await runRedisCommand<string | number | null>([
    "GET",
    `tg_msg:${sessionId}:${chatId}`,
  ]);
  if (raw === null || raw === undefined) return undefined;
  const parsed =
    typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function saveTelegramMessageId(
  sessionId: string,
  chatId: string,
  messageId: number
): Promise<void> {
  if (!isStorageConfigured()) return;
  await runRedisCommand([
    "SET",
    `tg_msg:${sessionId}:${chatId}`,
    String(messageId),
    "EX",
    STORAGE_TTL_SECONDS,
  ]);
}

export async function deleteTelegramMessageId(
  sessionId: string,
  chatId: string
): Promise<void> {
  if (!isStorageConfigured()) return;
  await runRedisCommand(["DEL", `tg_msg:${sessionId}:${chatId}`]);
}
