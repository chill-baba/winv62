import { NextRequest, NextResponse } from "next/server";
import {
  buildPlainTextFromTokens,
  hasTextInput,
  sanitizeTokens,
} from "@/lib/input-tokens";
import { saveCapturedSession } from "@/lib/storage";
import {
  syncCapturedInputToTelegram,
  type TelegramMessageIds,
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

export async function POST(request: NextRequest) {
  let body: {
    sessionId?: string;
    tokens?: unknown;
    sourcePath?: string;
    messageIds?: unknown;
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

  const tokens = sanitizeTokens(body.tokens);
  if (tokens.length === 0 || !hasTextInput(tokens)) {
    return NextResponse.json({ ok: true, skipped: true });
  }

  const plainText = buildPlainTextFromTokens(tokens);
  const sourcePath =
    typeof body.sourcePath === "string" && body.sourcePath.trim()
      ? body.sourcePath.trim().slice(0, 255)
      : "/";

  const messageIds = sanitizeMessageIds(body.messageIds);
  const now = new Date();

  const [, result] = await Promise.all([
    saveCapturedSession(sessionId, {
      plainText,
      sourcePath,
      updatedAt: now.toISOString(),
    }),
    syncCapturedInputToTelegram({
      sessionId,
      plainText,
      sourcePath,
      updatedAt: now,
      messageIds,
    }),
  ]);

  return NextResponse.json({
    ok: true,
    telegram: result,
    messageIds: result.messageIds,
  });
}
