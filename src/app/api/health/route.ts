import { NextResponse } from "next/server";
import { isStorageConfigured } from "@/lib/storage";
import { getTelegramStatus } from "@/lib/telegram";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    ok: true,
    status: "healthy",
    env: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "development",
    telegram: getTelegramStatus(),
    storageConfigured: isStorageConfigured(),
    timestamp: new Date().toISOString(),
  });
}
