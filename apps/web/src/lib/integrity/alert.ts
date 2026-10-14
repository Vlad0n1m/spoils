/**
 * Integrity alerts: one log line (always), then a POST to ALERT_WEBHOOK_URL if set — the same hook as the
 * invariant check (lib/admin/invariants.ts). The URL itself is never logged; a failure only logs.
 */
export async function sendAlert(text: string, env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  console.error(`[integrity] ${text}`);
  const url = env.ALERT_WEBHOOK_URL?.trim();
  if (!url) return;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text.slice(0, 1900) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error(`[integrity] alert webhook answered ${res.status}`);
  } catch (e) {
    console.error(`[integrity] alert webhook failed: ${e instanceof Error ? e.name : "error"}`);
  }
}
