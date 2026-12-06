import { timingSafeEqual } from "node:crypto";
import { handleUpdate } from "@/lib/telegram/bot";
import type { TelegramUpdate } from "@/lib/telegram/client";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
  const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
  if (!expected || !provided || provided.length !== expected.length ||
      !timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
    return new Response("Forbidden", { status: 403 });
  }

  let update: TelegramUpdate;
  try {
    update = await request.json() as TelegramUpdate;
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (!Number.isSafeInteger(update.update_id)) {
    return new Response("Bad Request", { status: 400 });
  }

  try {
    await handleUpdate(update);
    return new Response("OK");
  } catch (error) {
    console.error("[telegram] webhook update failed:", error);
    return new Response("Retry", { status: 500 });
  }
}
