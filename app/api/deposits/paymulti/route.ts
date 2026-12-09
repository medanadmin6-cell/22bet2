import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount, PAYMULTI_PAYMENT_KEY } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * PayMultiGateway webhook, at /api/deposits/paymulti.
 *
 * The body is not trusted for the outcome or the amount: after the signature
 * check we ask PayMultiGateway for the payment itself, then credit once. What
 * the event is trusted for is the payment id, because a start that timed out
 * never learned it.
 */
export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers.get("paymulti-signature"))) {
    console.warn("[paymulti] rejected a webhook with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { type?: unknown; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  // The type is also sent as a header, which is read if the body leaves it out.
  const named = typeof event.type === "string" ? event.type : (req.headers.get("paymulti-event-type") ?? "");
  const type = named.trim().toLowerCase();
  if (!["payment.succeeded", "payment.failed", "payment.canceled", "payment.reversed"].includes(type)) {
    // payment.created, payment.processing, refunds, payouts: received, nothing to do.
    return NextResponse.json({ ok: true, ignored: true });
  }

  const object = event.data?.object ?? {};
  const reference = typeof object.reference === "string" ? object.reference.trim() : "";
  const paymentId = typeof object.id === "string" ? object.id.trim() : "";
  if (!reference) {
    console.warn("[paymulti] webhook had no reference", type);
    return NextResponse.json({ ok: true, ignored: true });
  }

  if (type === "payment.reversed") {
    // The network took back a payment it had confirmed. If the player was
    // already credited, only a person can take that back.
    console.error("[paymulti] payment reversed after approval", { reference, paymentId });
  }

  const done = await settle(reference, paymentId);
  // A non-2xx is retried on their schedule, which is what an unsettled answer wants.
  if (!done) return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true });
}

/**
 * PayMulti-Signature is `t=<unix>,v1=<hex>`, where v1 is the HMAC-SHA256 of
 * `${t}.${rawBody}` keyed with the endpoint's whsec_ secret. Anything more than
 * five minutes from now is refused, so a captured delivery cannot be replayed.
 */
function signed(raw: string, header: string | null): boolean {
  const secret = process.env.PAYMULTI_WEBHOOK_SECRET;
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
 * Ask PayMultiGateway how the payment ended up and act on the answer. Crediting
 * is idempotent, so the webhook and the poll can arrive at once.
 * False means the answer is not final yet, so the webhook should be retried.
 */
async function settle(reference: string, paymentId: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "paymulti") return true;
  // A failed row is asked about again: they keep checking the network for
  // seven days, and a payment that lands after a prompt expired must credit.
  const wasFailed = payment.status === "failed";
  if (payment.status !== "pending" && !wasFailed) return true;

  try {
    let meta = (payment.metadata ?? {}) as Record<string, unknown>;
    // A row whose start never heard back has no id to ask with. The adapter
    // checks the payment really carries this reference before trusting it.
    if (!meta[PAYMULTI_PAYMENT_KEY] && paymentId) {
      meta = { ...meta, [PAYMULTI_PAYMENT_KEY]: paymentId };
      await supabase.from("payments").update({ metadata: meta }).eq("reference", reference);
    }

    const outcome = await adapterFor("paymulti").status(reference, meta);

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
    console.error("[paymulti] could not settle from the webhook", reference, err);
    return false;
  }
}
