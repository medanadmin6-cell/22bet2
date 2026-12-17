import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/**
 * PotPay's signed success callback, at /api/deposits/potpay.
 *
 * The body is not trusted for the outcome or the amount: after the signature
 * check we verify the reference with PotPay, then credit once. Their delivery
 * is best effort, so the status poll and the reconcile sweep remain the paths
 * that are relied on; this only makes a credit arrive sooner.
 */
export async function POST(req: Request) {
  const raw = await req.text();

  if (!signed(raw, req.headers.get("x-alphapay-signature"))) {
    console.warn("[potpay] rejected a callback with a bad signature");
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event: { event?: unknown; data?: { reference?: unknown } };
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const name = typeof event.event === "string" ? event.event.trim().toLowerCase() : "";
  if (name !== "payment.succeeded") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const reference = typeof event.data?.reference === "string" ? event.data.reference.trim() : "";
  if (!reference) {
    console.warn("[potpay] callback had no reference");
    return NextResponse.json({ ok: true, ignored: true });
  }

  const done = await settle(reference);
  if (!done) return NextResponse.json({ ok: false }, { status: 503 });
  return NextResponse.json({ ok: true });
}

/**
 * X-AlphaPay-Signature (their header name, not a typo of ours) is the hex
 * HMAC-SHA256 of the raw body, keyed with the merchant secret key.
 */
function signed(raw: string, header: string | null): boolean {
  const key = process.env.POTPAY_SECRET_KEY;
  if (!key || !header) return false;
  const expected = createHmac("sha256", key).update(raw).digest("hex");
  const given = Buffer.from(header.trim().toLowerCase().replace(/^sha256=/, ""));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * Ask PotPay how the collection ended up and act on the answer. Crediting is
 * idempotent, so the callback and the poll can arrive at once.
 * False means the answer is not final yet.
 */
async function settle(reference: string): Promise<boolean> {
  const supabase = db();
  if (!supabase) return false;

  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .maybeSingle();

  if (!payment || payment.provider !== "potpay") return true;
  // A failed row is asked about again: a first attempt can fail on the
  // checkout and the player can still pay afterwards, and that must credit.
  const wasFailed = payment.status === "failed";
  if (payment.status !== "pending" && !wasFailed) return true;

  try {
    const outcome = await adapterFor("potpay").status(
      reference,
      (payment.metadata ?? undefined) as Record<string, unknown> | undefined,
    );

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
    console.error("[potpay] could not settle from the callback", reference, err);
    return false;
  }
}
