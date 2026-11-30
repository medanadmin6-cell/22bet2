import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount, SHINOBIPAY_INTENT_KEY } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * ShinobiPay webhook, at /api/deposits/shinobipay.
 *
 * The body is not trusted for the outcome or the amount: after the signature
 * check we ask ShinobiPay for the intent itself, then credit once. What the
 * event is trusted for is the intent id, because a charge can only be asked
 * after by that id and a start that timed out never learned it.
 */
export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers.get("x-akwapay-signature"))) {
    console.warn("[shinobipay] rejected a webhook with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { type?: unknown; data?: { reference?: unknown; intent_id?: unknown } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const type = typeof event.type === "string" ? event.type.trim().toLowerCase() : "";
  if (type !== "payment_intent.succeeded" && type !== "payment_intent.failed") {
    // payment_intent.processing, payout.* and anything new: received, nothing to do.
    return NextResponse.json({ ok: true, ignored: true });
  }

  const reference = typeof event.data?.reference === "string" ? event.data.reference.trim() : "";
  const intentId = typeof event.data?.intent_id === "string" ? event.data.intent_id.trim() : "";
  if (!reference) {
    console.warn("[shinobipay] webhook had no reference", type);
    return NextResponse.json({ ok: true, ignored: true });
  }

  const done = await settle(reference, intentId);
  // A non-2xx is retried on their schedule, which is what an unsettled answer wants.
  if (!done) return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true });
}

/**
 * X-AkwaPay-Signature is `t=<unix>,v1=<hex>`, where v1 is the HMAC-SHA256 of
 * `${t}.${rawBody}` keyed with the whsec_ signing secret. Anything more than
 * five minutes from now is refused, so a captured delivery cannot be replayed.
 */
function signed(raw: string, header: string | null): boolean {
  const secret = process.env.SHINOBIPAY_WEBHOOK_SECRET;
  if (!secret || !header) return false;

  const parts = new Map<string, string>();
  for (const piece of header.split(",")) {
    const at = piece.indexOf("=");
    if (at > 0) parts.set(piece.slice(0, at).trim(), piece.slice(at + 1).trim());
  }
  const t = parts.get("t") ?? "";
  const v1 = (parts.get("v1") ?? "").toLowerCase();
  if (!/^\d+$/.test(t) || !v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;

  const expected = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  const given = Buffer.from(v1);
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * Ask ShinobiPay how the charge ended up and act on the answer. Crediting is
 * idempotent, so the webhook and the poll can arrive at once.
 * False means the answer is not final yet, so the webhook should be retried.
 */
async function settle(reference: string, intentId: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "shinobipay") return true;
  // A failed row is asked about again: a start can be written off while the
  // prompt is still on the handset, and a payment made after that must credit.
  const wasFailed = payment.status === "failed";
  if (payment.status !== "pending" && !wasFailed) return true;

  try {
    let meta = (payment.metadata ?? {}) as Record<string, unknown>;
    // A row whose start never heard back has no id to ask with. The adapter
    // checks the intent really carries this reference before trusting it.
    if (!meta[SHINOBIPAY_INTENT_KEY] && intentId) {
      meta = { ...meta, [SHINOBIPAY_INTENT_KEY]: intentId };
      await supabase.from("payments").update({ metadata: meta }).eq("reference", reference);
    }

    const outcome = await adapterFor("shinobipay").status(reference, meta);

    if (outcome.status === "confirmed") {
      await applyDepositCredit({
        userId: payment.user_id,
        amount: settledAmount(outcome, Number(payment.amount), payment.currency),
        currency: payment.currency,
        reference,
        provider: payment.provider,
      });
      return true;
    }
    if (outcome.status === "failed") {
      await supabase
        .from("payments")
        .update({ status: "failed", resolved_at: new Date().toISOString() })
        .eq("reference", reference)
        .eq("status", "pending");
      return true;
    }
    // Nothing new to record for a row already written off, so no retry.
    return wasFailed;
  } catch (err) {
    console.error("[shinobipay] could not settle from the webhook", reference, err);
    return false;
  }
}
