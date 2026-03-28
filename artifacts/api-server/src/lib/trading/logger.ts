import { db } from "@workspace/db";
import { botLogsTable } from "@workspace/db";

export async function addLog(
  level: string,
  message: string,
  data?: string | null
): Promise<void> {
  try {
    await db.insert(botLogsTable).values({ level, message, data: data ?? null });
  } catch {
    // ignore log failures
  }
}
