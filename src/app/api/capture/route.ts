import { NextRequest, NextResponse } from "next/server";
import {
  buildPlainTextFromTokens,
  hasTextInput,
  sanitizeTokens,
} from "@/lib/input-tokens";
import {
  deleteFailedCapture,
  getCapturedSession,
  saveCapturedSession,
  saveFailedCapture,
} from "@/lib/storage";
import {
  getTelegramStatus,
  sendTelegramFailureAlert,
  syncCapturedInputToTelegram,
  type TelegramMessageIds,
  type TelegramTargetKey,
} from "@/lib/telegram";

function sanitizeMessageIds(raw: unknown): TelegramMessageIds | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const out: TelegramMessageIds = {};
  for (const key of ["group", "personal"] as const) {
    const val = obj[key];
    if (typeof val === "number" && Number.isSafeInteger(val) && val > 0) {
      out[key] = val;
    }
  }
  return out.group || out.personal ? out : undefined;
}

function sanitizeOnlyTargets(raw: unknown): TelegramTargetKey[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TelegramTargetKey[] = [];
  for (const item of raw) {
    if ((item === "group" || item === "personal") && !out.includes(item)) {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

export async function POST(request: NextRequest) {
  let body: {
    sessionId?: string;
    tokens?: unknown;
    sourcePath?: string;
    messageIds?: unknown;
    onlyTargets?: unknown;
    fallbackAlert?: unknown;
    reason?: unknown;
  };

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const sessionId =
    typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (!sessionId || sessionId.length > 128) {
    return NextResponse.json({ error: "Invalid sessionId" }, { status: 400 });
  }

  const sourcePath =
    typeof body.sourcePath === "string" && body.sourcePath.trim()
      ? body.sourcePath.trim().slice(0, 255)
      : "/";

  const tokens = sanitizeTokens(body.tokens);
  const onlyTargets = sanitizeOnlyTargets(body.onlyTargets);

  if (body.fallbackAlert === true) {
    const plainText = tokens.length > 0 ? buildPlainTextFromTokens(tokens) : "";
    const reason =
      typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 255)
        : "Client delivery failed after retries";
    const alertSent = await sendTelegramFailureAlert({
      sessionId,
      sourcePath,
      plainText,
      failedTargets: onlyTargets ?? ["group", "personal"],
      reason,
    });
    return NextResponse.json({ ok: true, alertSent });
  }

  if (tokens.length === 0 || !hasTextInput(tokens)) {
    return NextResponse.json({ ok: true, skipped: true });
  }

  const plainText = buildPlainTextFromTokens(tokens);
  const messageIds = sanitizeMessageIds(body.messageIds);
  const now = new Date();

  // If Redis already recorded full delivery for this exact session text, avoid duplicate sends
  const existing = await getCapturedSession(sessionId);
  if (
    existing?.deliveryStatus?.allSent &&
    existing.plainText === plainText &&
    !onlyTargets
  ) {
    const status = getTelegramStatus();
    return NextResponse.json({
      ok: true,
      alreadyDelivered: true,
      telegram: {
        configured: status.configured,
        groupConfigured: status.groupConfigured,
        personalConfigured: status.personalConfigured,
        groupSent: status.groupConfigured,
        personalSent: status.personalConfigured,
        allSent: true,
        messageIds: messageIds ?? {},
      },
      messageIds: messageIds ?? {},
    });
  }

  const result = await syncCapturedInputToTelegram({
    sessionId,
    plainText,
    sourcePath,
    updatedAt: now,
    messageIds,
    onlyTargets,
  });

  const mergedGroupSent =
    (existing?.deliveryStatus?.groupSent ?? false) || result.groupSent;
  const mergedPersonalSent =
    (existing?.deliveryStatus?.personalSent ?? false) || result.personalSent;
  const mergedAllSent =
    result.configured &&
    (!result.groupConfigured || mergedGroupSent) &&
    (!result.personalConfigured || mergedPersonalSent);

  const errorSummary = result.errors
    ? Object.entries(result.errors)
        .map(([k, v]) => `${k}: ${v}`)
        .join("; ")
    : undefined;

  const sessionRecord = {
    plainText,
    sourcePath,
    updatedAt: now.toISOString(),
    deliveryStatus: {
      groupSent: mergedGroupSent,
      personalSent: mergedPersonalSent,
      allSent: mergedAllSent,
      ...(errorSummary ? { lastError: errorSummary } : {}),
    },
  };

  await Promise.all([
    saveCapturedSession(sessionId, sessionRecord),
    result.configured && !mergedAllSent
      ? saveFailedCapture(sessionId, sessionRecord)
      : deleteFailedCapture(sessionId),
  ]);

  return NextResponse.json({
    ok: true,
    telegram: result,
    messageIds: result.messageIds,
  });
}
