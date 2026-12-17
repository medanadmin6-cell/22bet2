import { alphapaySessionUrl } from "./alphapay-url";
import { alphapayPayoutFetch, isAlphapayPayoutPath } from "./alphapay-payout";
import type { Gateway } from "./countries";
import {
  cardsConfigured,
  chargePaid,
  createCharge,
  createCustomer,
  createMobileMoneyPaymentMethod,
  findChargeByReference,
  getCharge,
  v4Configured,
} from "./flutterwave-v4";

/**
 * Payment gateway adapters.
 *
 * Each rail has its own start / status shape, but they all end at the same
 * place: a confirmed status hands the reference to applyDepositCredit, which is
 * the only function allowed to move money into a wallet.
 *
 * Every adapter degrades to a clear error rather than throwing, so a missing
 * key shows the player a message instead of a stack trace.
 */

export type ChargeStatus = "pending" | "confirmed" | "failed";

/**
 * What the rail says became of a charge.
 *
 * The settled amount matters as much as the status. A player can start a
 * GH₵500 deposit and approve GH₵5 on the handset, and the rail will call that
 * successful — it is, it just is not the deposit that was asked for. Every
 * adapter that can report what actually arrived does, and the credit path uses
 * that figure rather than the one the player typed in.
 */
export interface ChargeOutcome {
  status: ChargeStatus;
  /** What the rail says actually settled. Absent when the rail does not say. */
  paidAmount?: number;
  paidCurrency?: string;
}

export interface StartResult {
  ok: boolean;
  /** Anything the payment row should remember, such as the rail's charge id. */
  metadata?: Record<string, unknown>;
  /** Hosted checkout URL, when the rail redirects. */
  redirectUrl?: string;
  /** True when the player must approve a prompt on their handset. */
  awaitingPrompt?: boolean;
  /** True when the rail additionally wants an OTP typed in. */
  awaitingOtp?: boolean;
  error?: string;
}

export interface GatewayAdapter {
  id: Gateway;
  label: string;
  start(opts: StartOpts): Promise<StartResult>;
  /** `meta` is the payment row's metadata, which may carry the charge id. */
  status(reference: string, meta?: Record<string, unknown>): Promise<ChargeOutcome>;
}

export interface StartOpts {
  reference: string;
  /** The player's id, where a rail can file the charge against it. */
  userId?: string;
  /**
   * The network the player picked on the deposit screen, as its label.
   *
   * Absent on a rail that never asks. The prefix is only a guess — Ghana has
   * had number portability since 2011, so a 024 that now sits on AirtelTigo is
   * ordinary, and charging it as MTN is refused by the rail.
   */
  network?: string;
  amount: number;
  currency: string;
  phone: string;
  email: string;
  name: string;
  redirectUrl: string;
}

function env(name: string): string | null {
  return process.env[name] || null;
}

// ------------------------------------------------------------ Flutterwave

/**
 * The network has to be named on a Ghana mobile-money charge, and the number's
 * prefix is the only thing we have to name it from.
 *
 * Unknown prefixes fall to MTN, which carries most of the country. Getting it
 * wrong costs a rejected charge and a clear message, not a lost payment.
 *
 * Telecel Cash is still VODAFONE to the rail, whatever the network calls itself
 * now. These are the codes a working v4 integration sends.
 */
/** What the player chose, falling back to what their prefix suggests. */
export function resolveNetwork(label: string | undefined, phone: string): "MTN" | "VODAFONE" | "AIRTELTIGO" {
  const n = (label ?? "").toLowerCase();
  if (n.includes("mtn")) return "MTN";
  if (n.includes("telecel") || n.includes("vodafone")) return "VODAFONE";
  if (n.includes("airtel") || n.includes("tigo")) return "AIRTELTIGO";
  return ghanaNetwork(phone);
}

export function ghanaNetwork(phone: string): "MTN" | "VODAFONE" | "AIRTELTIGO" {
  const digits = String(phone || "").replace(/\D/g, "");
  // Reduce to the local significant number, however it was typed.
  const local = digits.startsWith("233") ? digits.slice(3) : digits.replace(/^0+/, "");
  const prefix = local.slice(0, 2);
  if (prefix === "20" || prefix === "50") return "VODAFONE";
  if (prefix === "26" || prefix === "27" || prefix === "56" || prefix === "57") return "AIRTELTIGO";
  return "MTN";
}

/**
 * Ask v4 how a charge ended up.
 *
 * The charge id is the authoritative way to ask, so it is used whenever the
 * payment row kept one. Looking it up by our own reference is the fallback for
 * a row written before the id came back.
 */
async function v4Outcome(reference: string, meta?: Record<string, unknown>): Promise<ChargeOutcome> {
  const chargeId = typeof meta?.charge_id === "string" ? meta.charge_id : undefined;
  const charge = chargeId ? await getCharge(chargeId) : await findChargeByReference(reference);

  // A charge that is not there yet is a player still holding the prompt. That
  // is pending, not failed — failing it would strand them.
  if (!charge) return { status: "pending" };

  const s = String(charge.status ?? "").toLowerCase();
  const status: ChargeStatus = chargePaid(charge)
    ? "confirmed"
    : s === "failed" || s === "voided"
      ? "failed"
      : "pending";
  const paid = Number(charge.amount);
  return {
    status,
    paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
    paidCurrency: charge.currency,
  };
}

/**
 * Ghana: a mobile-money charge the player approves on the handset.
 *
 * Three calls make one charge on v4 — the customer, the payment method, then
 * the charge itself — and the player sees none of that. They see the prompt.
 */
const flutterwaveMomo: GatewayAdapter = {
  id: "flutterwave_momo",
  label: "Mobile money",
  async start({ reference, amount, currency, phone, email, name, redirectUrl, network }) {
    if (!v4Configured()) return { ok: false, error: "Mobile money is not available right now" };

    const customer = await createCustomer({
      email: email || `${phone}@3btafric.com`,
      name,
      phone,
      dialCode: "233",
      reference,
    });
    if (!customer.ok || !customer.data?.id) {
      return { ok: false, error: customer.error ?? "Could not start the charge" };
    }

    const method = await createMobileMoneyPaymentMethod({
      countryCode: "233",
      network: resolveNetwork(network, phone),
      phone,
    });
    if (!method.ok || !method.data?.id) {
      return { ok: false, error: method.error ?? "That number was not accepted" };
    }

    const charge = await createCharge({
      reference,
      amount,
      currency,
      customerId: customer.data.id,
      paymentMethodId: method.data.id,
      // The real one, not an empty string. Mobile money normally resolves on
      // the handset, but v4 can still answer with a redirect step, and an
      // empty redirect_url leaves the player nowhere to come back to.
      redirectUrl,
    });
    if (!charge.ok || !charge.data) {
      return { ok: false, error: charge.error ?? "Could not start the charge" };
    }

    const step = charge.data.step;
    return {
      ok: true,
      metadata: { charge_id: charge.data.chargeId },
      redirectUrl: step.kind === "redirect" ? step.url : undefined,
      awaitingPrompt: step.kind !== "redirect",
    };
  },
  status: v4Outcome,
};

/**
 * Nigeria: our own checkout page, on our own domain.
 *
 * There is nothing to call at the start of this one. The player is sent to
 * /checkout, types the card there, and the routes under /api/deposits/card do
 * the talking to Flutterwave v4. All this adapter owes the rest of the app is
 * a way to ask how the charge ended up.
 */
const flutterwaveCard: GatewayAdapter = {
  id: "flutterwave_card",
  label: "Card",
  async start({ reference }) {
    if (!cardsConfigured()) return { ok: false, error: "Card payments are not available right now" };
    return { ok: true, redirectUrl: `/checkout?reference=${encodeURIComponent(reference)}` };
  },
  status: v4Outcome,
};

// -------------------------------------------------------------- Web Rabbit

const WEBRABBIT_BASE = "https://api.webrabbitmedia.com";

/**
 * Web Rabbit: Ghana mobile money.
 *
 * Written against their OpenAPI document rather than guessed. Two things in it
 * shape this adapter:
 *
 *   - There is no client reference field. Web Rabbit mints the id, so the
 *     payment row has to remember `transaction_id` and every later question is
 *     asked with that, not with our own reference.
 *   - The HTTP status carries the outcome: 201 approved outright, 202 prompt
 *     sent and waiting, 200 resolved to a final failure. A 200 here is not
 *     success, which is the one way this API will catch you out.
 *
 * Our reference goes in the Idempotency-Key, so a retried start cannot charge
 * a player twice — it replays the original response instead.
 */
const webrabbit: GatewayAdapter = {
  id: "webrabbit",
  label: "Mobile Money",
  async start({ reference, amount, phone, email, redirectUrl }) {
    const key = env("WEBRABBIT_SECRET_KEY");
    if (!key) return { ok: false, error: "Mobile money is not available right now" };

    // Their upstream rejects a reference carrying anything but letters and
    // digits -- "Reference should not contain any special characters" -- and
    // ours is BLX-XXXXXXXX-XXXXX. The hyphens failed every charge before this,
    // so the reference is flattened on the way out. Stripping is deterministic
    // and the segments keep it unique, so it still traces back to the row.
    const plainRef = reference.replace(/[^A-Za-z0-9]/g, "");

    try {
      const res = await fetch(`${WEBRABBIT_BASE}/v1/collect/momo`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": plainRef,
          // Undeclared live traffic is recorded as such; naming ourselves costs
          // nothing and keeps our calls attributable in their dashboard.
          "HTTP-Referer": new URL(redirectUrl).origin,
          "X-Webrabbitmedia-Title": "3btafric",
        },
        body: JSON.stringify({
          amount: Math.round(amount * 100) / 100,
          subscriber_number: phone,
          // Aliases are normalised on their side: VODAFONE and AIRTELTIGO are
          // accepted and echoed back as TELECEL and AT.
          network: ghanaNetwork(phone),
          desc: plainRef,
          customer_email: email || undefined,
        }),
      });

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;

      if (res.status === 401 || res.status === 403) {
        console.error("[webrabbit] key rejected", res.status, json?.reason ?? json?.message);
        return { ok: false, error: "Deposits are being set up. Please try again shortly." };
      }
      if (res.status === 422) {
        return { ok: false, error: "That mobile money number could not be found. Check it and try again." };
      }
      if (!res.ok) {
        console.error("[webrabbit] start refused", res.status, json?.reason ?? json?.message);
        return { ok: false, error: "Could not start your payment. Please try again." };
      }

      const transactionId = json?.transaction_id ? String(json.transaction_id) : null;
      const metadata = transactionId ? { wrTransactionId: transactionId } : undefined;

      // 200 is their "resolved to a final failure", not success.
      if (res.status === 200 || json?.status === "failed") {
        const why = String(json?.reason_code ?? "");
        // The reason is the only thing that explains a refusal after the fact,
        // and the player is deliberately not shown it. Logged with their
        // transaction id so a failure can still be traced on their side, since
        // a start that fails never gets to write metadata on the payment row.
        console.error("[webrabbit] charge failed", {
          reference,
          transactionId,
          reasonCode: why,
          reason: json?.reason,
          code: json?.code,
        });
        return {
          ok: false,
          error:
            why === "insufficient_funds"
              ? "There is not enough money in that wallet."
              : why === "prompt_expired"
                ? "The approval prompt expired. Try again and approve it on your phone."
                : why === "cancelled"
                  ? "That payment was cancelled on your phone."
                  : why === "unsupported_network"
                    ? "That number is not on a supported mobile money network."
                    : "That payment did not go through. Try again.",
        };
      }

      // 201 is approved already; the status poll picks it up on its next tick.
      return { ok: true, metadata, awaitingPrompt: res.status === 202 };
    } catch (err) {
      console.error("[webrabbit] start", err);
      return { ok: false, error: "Could not start checkout" };
    }
  },

  async status(reference, meta) {
    const key = env("WEBRABBIT_SECRET_KEY");
    if (!key) return { status: "pending" };

    const id = meta?.wrTransactionId;
    // Without their id there is nothing to ask about: our own reference is
    // only an idempotency key to them, not something they can be queried by.
    if (!id) return { status: "pending" };

    try {
      const res = await fetch(`${WEBRABBIT_BASE}/v1/transactions/${encodeURIComponent(String(id))}`, {
        headers: { Authorization: `Bearer ${key}` },
        cache: "no-store",
      });
      // Not filed yet is not failure.
      if (res.status === 404) return { status: "pending" };
      if (!res.ok) return { status: "pending" };

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const state = String(json?.status ?? "").toLowerCase();

      if (state === "reversed") {
        // An approved charge unwound after the fact. Treated as failed so it
        // can never credit, and logged loudly because a credit may already
        // have been made against it and only a human can take that back.
        console.error("[webrabbit] charge reversed after approval", reference, id);
        return { status: "failed" };
      }

      // The player paid the gross; the fee is ours to carry, so that is the
      // figure credited rather than net_amount.
      const paid = Number(json?.gross_amount);

      return {
        status: state === "approved" ? "confirmed" : state === "failed" ? "failed" : "pending",
        paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
        paidCurrency: typeof json?.currency === "string" ? json.currency : undefined,
      };
    } catch {
      return { status: "pending" };
    }
  },
};

// -------------------------------------------------------------- theTeller

function thetellerBase(): string {
  // Production unless a deployment deliberately asks for the test host, so a
  // missing variable cannot quietly point live traffic at a sandbox.
  return env("THETELLER_ENV") === "test"
    ? "https://test.theteller.net"
    : "https://prod.theteller.net";
}

/** `Authorization: Basic base64(username:apiKey)`, as their docs specify. */
function thetellerAuth(): string | null {
  const user = env("THETELLER_USERNAME");
  const key = env("THETELLER_API_KEY");
  if (!user || !key) return null;
  return Buffer.from(`${user}:${key}`, "utf8").toString("base64");
}

/**
 * A transaction id theTeller will accept: exactly 12 digits, and unique.
 *
 * Our own BLX-XXXXXXXX-XXXXX cannot be used — not the right shape, and not
 * numeric — so one is minted here and kept on the payment row, the way Web
 * Rabbit's id is. A reused id is refused outright with code 909, so this is
 * time-ordered with a random tail rather than random alone.
 */
function tellerTransactionId(): string {
  const stamp = String(Date.now()).slice(-8);
  const tail = String(Math.floor(Math.random() * 10_000)).padStart(4, "0");
  return `${stamp}${tail}`;
}

/**
 * "0241234567": the local form theTeller's own samples use.
 *
 * Our rows hold the international 233XXXXXXXXX, and a charge sent that way is
 * declined -- the same payload with a local number is approved. Handles a
 * number typed either way, since the deposit screen lets a player edit it.
 */
function localGhanaNumber(phone: string): string {
  const digits = String(phone || "").replace(/\D/g, "");
  const local = digits.startsWith("233") ? digits.slice(3) : digits.replace(/^0+/, "");
  return `0${local.slice(-9)}`;
}

/** Their r-switch codes, from the network our own prefix check reports. */
function tellerSwitch(label: string | undefined, phone: string): "MTN" | "VDF" | "ATL" {
  const network = resolveNetwork(label, phone);
  if (network === "VODAFONE") return "VDF";
  if (network === "AIRTELTIGO") return "ATL";
  return "MTN";
}

/**
 * theTeller: Ghana mobile money.
 *
 * Their codes carry the outcome and HTTP status does not, so everything turns
 * on `code`: 000 approved, 111 the prompt is out and the customer has not
 * acted yet, and the rest are refusals. 600, 979 and 999 are configuration
 * faults — denied access, bad credentials, missing merchant id — and are kept
 * apart from a declined payment because they are the operator's problem, not
 * the player's.
 */
const theteller: GatewayAdapter = {
  id: "theteller",
  label: "Mobile Money",
  async start({ reference, amount, phone, network }) {
    const auth = thetellerAuth();
    const merchantId = env("THETELLER_MERCHANT_ID");
    if (!auth || !merchantId) return { ok: false, error: "Mobile money is not available right now" };

    const transactionId = tellerTransactionId();

    // Their process endpoint rings the handset and then holds the connection
    // open waiting for the customer, sometimes answering nothing at all --
    // measured at two minutes with zero bytes while the prompt had already
    // arrived. Left unbounded that becomes a function timeout, and the player
    // is told the payment failed while a live prompt sits on their phone.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 25_000);

    try {
      const res = await fetch(`${thetellerBase()}/v1.1/transaction/process`, {
        method: "POST",
        signal: abort.signal,
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        },
        body: JSON.stringify({
          // Pesewas, zero-padded to twelve: "000000000100" is GHS 1.
          amount: String(Math.round(amount * 100)).padStart(12, "0"),
          processing_code: "000200",
          transaction_id: transactionId,
          desc: reference.replace(/[^A-Za-z0-9]/g, ""),
          merchant_id: merchantId,
          subscriber_number: localGhanaNumber(phone),
          "r-switch": tellerSwitch(network, phone),
        }),
      });

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const code = String(json?.code ?? "");
      const reason = String(json?.reason ?? "");

      // Keep the id whatever happens: without it a charge cannot be chased up
      // on their side, and a failed start never gets to write metadata. The
      // number and network go with it because a decline is usually about the
      // wallet, and the row otherwise records which player asked but not what
      // was actually charged.
      const metadata = {
        tellerTransactionId: transactionId,
        subscriberNumber: localGhanaNumber(phone),
        network: tellerSwitch(network, phone),
      };

      if (code === "000") return { ok: true, metadata };
      if (code === "111") return { ok: true, metadata, awaitingPrompt: true };

      if (code === "600" || code === "979" || code === "999" || code === "909") {
        console.error("[theteller] configuration refused", { reference, transactionId, code, reason });
        return { ok: false, metadata, error: "Deposits are being set up. Please try again shortly." };
      }

      console.error("[theteller] charge refused", { reference, transactionId, code, reason });
      return {
        ok: false,
        metadata,
        error:
          code === "105"
            ? "That amount was not accepted. Try a different amount."
            : // 100 is a generic decline from the network, and the common cause
              // by far is a wallet that cannot cover the amount: the debit is
              // refused outright, within seconds, without the customer ever
              // being prompted. Measured on a live wallet -- GHS 10 prompted,
              // GHS 50 and above were refused on the spot.
              "That payment was declined. Check there is enough money in that mobile money wallet, then try again.",
      };
    } catch (err) {
      // A charge that never answered still rang the phone, so this is not a
      // failure -- it is an unknown that only the status call can settle. The
      // id goes back with it and the poll takes over, which is the one path
      // that cannot credit a player twice or write off a payment they are
      // about to approve.
      console.error("[theteller] start did not answer", {
        reference,
        transactionId,
        aborted: abort.signal.aborted,
        err,
      });
      return {
        ok: true,
        metadata: { tellerTransactionId: transactionId },
        awaitingPrompt: true,
      };
    } finally {
      clearTimeout(timer);
    }
  },

  async status(reference, meta) {
    const auth = thetellerAuth();
    const merchantId = env("THETELLER_MERCHANT_ID");
    const id = meta?.tellerTransactionId;
    if (!auth || !merchantId || !id) return { status: "pending" };

    try {
      // Bounded for the same reason the charge is: their host can accept a
      // connection and then answer nothing. A poll that hangs is a poll that
      // never runs again.
      const res = await fetch(
        `${thetellerBase()}/v1.1/users/transactions/${encodeURIComponent(String(id))}/status`,
        {
          headers: {
            Authorization: `Basic ${auth}`,
            "Merchant-Id": merchantId,
            "Cache-Control": "no-cache",
          },
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) return { status: "pending" };

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const code = String(json?.code ?? "");
      const state = String(json?.status ?? "").toLowerCase();

      if (code === "000" || state === "approved") {
        // Not symmetrical: the charge goes out in pesewas as a padded string,
        // and the status comes back in whole cedis as a number. A GHS 1 charge
        // sent as "000000000100" reads back as 1. Dividing by a hundred here
        // would credit a player a hundredth of what they paid.
        const paid = Number(json?.amount);
        return {
          status: "confirmed",
          paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
        };
      }
      // 111 is the prompt still out. Anything unrecognised is also left
      // pending: a word we do not know must never read as a refusal on a
      // charge the customer may yet approve.
      if (code === "111" || state === "pending") return { status: "pending" };

      // They reuse 999 for "Transaction not found", which is the same answer a
      // charge gives before it has been filed -- not a refusal. Reading it as
      // one would mark a payment failed while the customer is still holding
      // the prompt, and the reconcile sweep would write that down for good.
      if (/not found/i.test(String(json?.reason ?? ""))) return { status: "pending" };

      if (state === "declined" || state === "failed") return { status: "failed" };

      if (code && code !== "111") {
        console.warn("[theteller] unmapped status", { reference, id, code, state });
      }
      return { status: "pending" };
    } catch {
      return { status: "pending" };
    }
  },
};

/**
 * The manual rail: the player sends money to the displayed agent number and
 * uploads a screenshot. Nothing is automatic, so the status stays pending until
 * the operator confirms it in the console.
 */
// ------------------------------------------------------------------ Pycue

const PYCUE_BASE = "https://pycue.com/api/v1";

/** MTN / TELECEL / AIRTELTIGO, the vocabulary Pycue uses.
 *  TELECEL is what Vodafone Cash became. */
function momoNetwork(label: string | undefined, phone: string): "MTN" | "TELECEL" | "AIRTELTIGO" {
  const network = resolveNetwork(label, phone);
  if (network === "VODAFONE") return "TELECEL";
  if (network === "AIRTELTIGO") return "AIRTELTIGO";
  return "MTN";
}

/**
 * Pycue: Ghana mobile money.
 *
 * Their documentation is explicit about two things that decide how this is
 * written, and both are easy to get wrong:
 *
 *   - There is no outbound webhook. Nothing is ever delivered to us, so the
 *     only way a completion is ever seen is the response to our own request
 *     or polling. A credit path waiting on a callback would never fire.
 *   - RESERVED means the outcome is unknown, not failed. Reading it as a
 *     refusal would write off a payout that is still in flight.
 *
 * clientReference is our own reference and is unique per organisation at
 * their database level, so a retried start returns the original transaction
 * rather than charging twice.
 */
const pycue: GatewayAdapter = {
  id: "pycue",
  label: "Mobile Money",
  async start({ reference, amount, phone, network, userId }) {
    const key = env("PYCUE_SECRET_KEY");
    if (!key) return { ok: false, error: "Mobile money is not available right now" };

    try {
      const res = await fetch(`${PYCUE_BASE}/deposits`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          // Decimal string in cedis, at most two places -- not pesewas.
          amount: amount.toFixed(2),
          phoneNumber: localGhanaNumber(phone),
          network: momoNetwork(network, phone),
          clientReference: reference,
          ...(userId ? { externalUserId: userId } : {}),
        }),
        signal: AbortSignal.timeout(25_000),
      });

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const data = (json?.data ?? {}) as Record<string, unknown>;
      const txn = (data.transaction ?? data) as Record<string, unknown>;
      const id = txn?.id ? String(txn.id) : null;
      const metadata = id ? { pycueTransactionId: id } : undefined;

      if (json?.success === true && id) {
        // Their 201 is an accepted prompt, never a confirmation of funds. The
        // status poll is what decides, which is the same shape every other
        // rail here uses.
        return { ok: true, metadata, awaitingPrompt: true };
      }

      const error = (json?.error ?? {}) as Record<string, unknown>;
      const code = String(error.code ?? "");
      console.error("[pycue] deposit refused", { reference, code, message: error.message });

      if (["UNAUTHORIZED", "FORBIDDEN", "ORG_SUSPENDED", "CONFIGURATION_ERROR"].includes(code)) {
        return { ok: false, metadata, error: "Deposits are being set up. Please try again shortly." };
      }
      if (code === "PROVIDER_ERROR") {
        return { ok: false, metadata, error: "The payment service is busy. Please try again in a minute." };
      }
      return {
        ok: false,
        metadata,
        error: "That payment was declined. Check there is enough money in that mobile money wallet, then try again.",
      };
    } catch (err) {
      // A charge that never answered may still have prompted the handset, so
      // this is handed to the poll rather than called a failure.
      console.error("[pycue] deposit did not answer", { reference, err });
      return { ok: true, awaitingPrompt: true };
    }
  },

  async status(reference, meta) {
    const key = env("PYCUE_SECRET_KEY");
    const id = meta?.pycueTransactionId;
    if (!key || !id) return { status: "pending" };

    try {
      const res = await fetch(`${PYCUE_BASE}/transactions/${encodeURIComponent(String(id))}`, {
        headers: { Authorization: `Bearer ${key}` },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return { status: "pending" };

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const data = (json?.data ?? {}) as Record<string, unknown>;
      const txn = (data.transaction ?? data) as Record<string, unknown>;
      const state = String(txn?.status ?? "").toUpperCase();

      if (state === "SUCCESS") {
        const paid = Number(txn?.amount);
        return {
          status: "confirmed",
          paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
          paidCurrency: typeof txn?.currency === "string" ? txn.currency : undefined,
        };
      }
      if (state === "FAILED" || state === "CANCELLED") return { status: "failed" };

      // PENDING, PROCESSING and RESERVED are all "keep asking". RESERVED in
      // particular is documented as an unknown outcome, never a refusal.
      if (state && !["PENDING", "PROCESSING", "RESERVED"].includes(state)) {
        console.warn("[pycue] unmapped status", { reference, id, state });
      }
      return { status: "pending" };
    } catch {
      return { status: "pending" };
    }
  },
};

// ---------------------------------------------------------------- AlphaPay

/**
 * AlphaPay (https://docs.alphapay.me), the same hosted checkout Betzone uses.
 *
 * A deposit opens a checkout session. The player picks the mobile-money
 * network on AlphaPay's page. Nothing is credited until that session is PAID.
 * sk_test_ keys use the sandbox host; sk_live_ keys use the live host.
 */
function alphapayApiBase(): string {
  const forced = env("ALPHAPAY_API_BASE");
  if (forced) return forced.replace(/\/+$/, "");
  const key = env("ALPHAPAY_SECRET_KEY") ?? "";
  return key.startsWith("sk_test_")
    ? "https://sandbox-api.alphapay.me/api/v1"
    : "https://api.alphapay.me/api/v1";
}

/** AlphaPay takes a Ghana number the way it is dialled locally: 0241234567. */
function alphapayPhone(phone: string, currency: string): string {
  const digits = phone.replace(/\D/g, "");
  if (String(currency).toUpperCase() === "GHS" && digits.length >= 9) {
    return `0${digits.slice(-9)}`;
  }
  return digits;
}

function pushAlphapayText(parts: string[], value: unknown) {
  if (typeof value === "string" && value.trim()) parts.push(value.trim());
  else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) parts.push(item.trim());
    }
  }
}

/** Drop anything that could be a secret before a message is shown to a player. */
function publicAlphapayMessage(raw: string): string {
  const stripped = raw
    .replace(/sk_(?:live|test)_[A-Za-z0-9_-]+/gi, "")
    .replace(/bearer\s+\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "AlphaPay rejected this checkout";
  return stripped.slice(0, 240);
}

function alphapayErrorMessage(json: unknown, status: number): string {
  const fallback = status ? `AlphaPay rejected this checkout (HTTP ${status})` : "Could not start checkout";
  if (!json || typeof json !== "object") return fallback;
  const body = json as Record<string, unknown>;
  const parts: string[] = [];
  const err = body.error;
  if (typeof err === "string") pushAlphapayText(parts, err);
  else if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    pushAlphapayText(parts, record.message);
    pushAlphapayText(parts, record.detail);
    for (const [field, value] of Object.entries(record)) {
      if (field === "message" || field === "code" || field === "detail") continue;
      if (typeof value === "string" && value.trim()) parts.push(`${field}: ${value.trim()}`);
      else if (Array.isArray(value)) {
        const texts = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        if (texts.length) parts.push(`${field}: ${texts.join(" ")}`);
      }
    }
  }
  pushAlphapayText(parts, body.message);
  if (typeof body.detail === "string") pushAlphapayText(parts, body.detail);
  const joined = [...new Set(parts)].join(" ");
  return joined ? publicAlphapayMessage(joined) : fallback;
}

async function alphapayRequest(
  path: string,
  init?: RequestInit,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const key = env("ALPHAPAY_SECRET_KEY");
  if (!key) return { ok: false, error: "Mobile money is not available right now" };
  // Payout routes are the only AlphaPay calls that must leave via the static
  // proxy. Checkout, status, and the webhook stay on a direct connection.
  if (isAlphapayPayoutPath(path)) return alphapayPayoutCall(path, init, key);
  try {
    const res = await fetch(`${alphapayApiBase()}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
    });
    return alphapayCallResult(path, res);
  } catch (err) {
    console.error("[alphapay]", path, err);
    return { ok: false, error: "Could not reach AlphaPay. Try again." };
  }
}

/**
 * Send one AlphaPay payout request through ALPHAPAY_PAYOUT_PROXY_URL.
 * A missing proxy is a failure: calling AlphaPay directly would use Vercel's
 * changing address, which the payout whitelist rejects.
 */
async function alphapayPayoutCall(
  path: string,
  init: RequestInit | undefined,
  key: string,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const sent = await alphapayPayoutFetch(`${alphapayApiBase()}${path}`, {
      method: init?.method,
      headers: alphapayPayoutHeaders(key, init),
      body: alphapayPayoutBody(init?.body),
      signal: AbortSignal.timeout(25_000),
    });
    if ("error" in sent) return { ok: false, error: sent.error };
    return alphapayCallResult(path, sent.response);
  } catch (err) {
    console.error("[alphapay] payout", path, payoutErrorText(err));
    return { ok: false, error: "Could not reach AlphaPay. Try again." };
  }
}

function alphapayPayoutHeaders(key: string, init?: RequestInit): Record<string, string> {
  const extra: Record<string, string> = {};
  const raw = init?.headers;
  if (raw instanceof Headers) {
    raw.forEach((value, name) => {
      extra[name] = value;
    });
  } else if (Array.isArray(raw)) {
    for (const [name, value] of raw) extra[name] = value;
  } else if (raw) {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value === "string") extra[name] = value;
    }
  }
  delete extra.authorization;
  delete extra.Authorization;
  return {
    Accept: "application/json",
    ...extra,
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
    Authorization: `Bearer ${key}`,
  };
}

/** Payout bodies are JSON. Anything else is dropped rather than sent raw. */
function alphapayPayoutBody(body: BodyInit | null | undefined): string | undefined {
  return typeof body === "string" ? body : undefined;
}

/** Drop proxy credentials before a transport error is written to the logs. */
function payoutErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\/\/[^\s/@]+(?::[^\s/@]*)?@/g, "//").slice(0, 240);
}

async function alphapayCallResult(
  path: string,
  res: { ok: boolean; status: number; json: () => Promise<unknown> },
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const data = ((json && typeof json === "object" && "data" in json ? json.data : json) ??
    {}) as Record<string, unknown>;
  if (!res.ok || json?.success === false) {
    const message = alphapayErrorMessage(json, res.status);
    console.error("[alphapay]", path, res.status, message);
    return { ok: false, error: message };
  }
  return { ok: true, data };
}

/** One authenticated AlphaPay read. Null when the call does not succeed. */
export async function alphapayRead(path: string): Promise<Record<string, unknown> | null> {
  const found = await alphapayRequest(path);
  return found.ok ? found.data : null;
}

const alphapay: GatewayAdapter = {
  id: "alphapay",
  label: "Mobile Money",
  async start({ reference, amount, currency, phone, email, name, redirectUrl }) {
    let origin: string;
    try {
      origin = new URL(redirectUrl).origin;
    } catch {
      return { ok: false, error: "Mobile money is not available right now" };
    }

    const country =
      currency.toUpperCase() === "GHS" ? "GH" : currency.toUpperCase() === "NGN" ? "NG" : undefined;
    const host = new URL(origin).hostname;
    const created = await alphapayRequest("/checkout-sessions/", {
      method: "POST",
      body: JSON.stringify({
        amount: amount.toFixed(2),
        currency: currency.toUpperCase(),
        description: `Deposit ${reference}`,
        ...(country ? { country } : {}),
        customer_email: email || `deposit+${reference.toLowerCase()}@${host}`,
        customer_name: name || "Player",
        customer_phone: alphapayPhone(phone, currency),
        return_url: redirectUrl,
        metadata: { reference },
      }),
    });
    if (!created.ok) return { ok: false, error: created.error };

    const checkout = alphapaySessionUrl(created.data.checkout_url);
    if (!checkout) return { ok: false, error: "Could not open the payment page" };

    const id = created.data.id == null ? undefined : String(created.data.id);
    return {
      ok: true,
      redirectUrl: checkout,
      metadata: {
        alphapay_session_id: id,
        alphapay_id: id,
        checkout_url: checkout,
      },
    };
  },

  async status(reference, meta) {
    const id = typeof meta?.alphapay_session_id === "string" ? meta.alphapay_session_id : "";
    if (!id) return { status: "pending" };

    const found = await alphapayRequest(`/checkout-sessions/${encodeURIComponent(id)}/status/`);
    if (!found.ok) return { status: "pending" };

    const session = String(found.data.status ?? "").toUpperCase();
    const transaction = String(found.data.transaction_status ?? "").toUpperCase();
    const status: ChargeStatus =
      session === "PAID" || transaction === "SUCCESS"
        ? "confirmed"
        : ["CANCELLED", "CANCELED", "EXPIRED", "FAILED"].includes(session) ||
            transaction === "FAILED" ||
            transaction === "CANCELLED"
          ? "failed"
          : "pending";
    if (status === "pending" && session && !["PENDING", "PROCESSING"].includes(session)) {
      console.warn("[alphapay] unmapped status", { reference, id, session, transaction });
    }
    const raw = Number(found.data.amount);
    return {
      status,
      paidAmount: Number.isFinite(raw) && raw > 0 ? raw : undefined,
      paidCurrency: typeof found.data.currency === "string" ? found.data.currency : undefined,
    };
  },
};

// ---------------------------------------------------------------- OpusTack

const OPUSTACK_BASE = "https://opustack-pay-production.up.railway.app";

/**
 * OpusTack Pay: Ghana mobile money on a hosted checkout.
 *
 * Initialize opens a checkout the player is redirected to, where they pick the
 * network and approve the prompt. Three things in their API shape this:
 *
 *   - Amounts are whole pesewas, in and out. GHS 200 goes out as 20000 and a
 *     verify answers 20000, so both directions are converted here.
 *   - They take our own reference and answer to it, so nothing of theirs has
 *     to be remembered to ask after a charge later.
 *   - The customer comes back to callback_url with ?reference= added, so the
 *     return goes to /api/deposits/opustack rather than a URL that already
 *     carries a query string of its own.
 *
 * sk_test_ and sk_live_ keys share one host. The key decides the mode.
 */
const opustack: GatewayAdapter = {
  id: "opustack",
  label: "Mobile Money",
  async start({ reference, amount, currency, email, redirectUrl }) {
    const key = env("OPUSTACK_SECRET_KEY");
    if (!key) return { ok: false, error: "Mobile money is not available right now" };

    let origin: string;
    try {
      origin = new URL(redirectUrl).origin;
    } catch {
      return { ok: false, error: "Mobile money is not available right now" };
    }

    try {
      const res = await fetch(`${OPUSTACK_BASE}/v1/transactions/initialize`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          // An email is required and Ghana players rarely have one on file.
          email: email || `deposit+${reference.toLowerCase()}@${new URL(origin).hostname}`,
          amount: Math.round(amount * 100),
          currency: currency.toUpperCase(),
          reference,
          callback_url: `${origin}/api/deposits/opustack`,
          metadata: { reference },
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(25_000),
      });

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const data = (json?.data ?? {}) as Record<string, unknown>;
      const checkout = typeof data.authorization_url === "string" ? data.authorization_url : "";

      if (!res.ok || json?.status !== true || !/^https:\/\//.test(checkout)) {
        console.error("[opustack] start refused", { reference, status: res.status, message: json?.message });
        // 401 is a bad key and 403 is live payments paused on the account:
        // both are the operator's to fix, not something the player did.
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: "Deposits are being set up. Please try again shortly." };
        }
        return { ok: false, error: "Could not start your payment. Please try again." };
      }

      return {
        ok: true,
        redirectUrl: checkout,
        metadata: {
          opustack_access_code: typeof data.access_code === "string" ? data.access_code : undefined,
          checkout_url: checkout,
        },
      };
    } catch (err) {
      console.error("[opustack] start", reference, err);
      return { ok: false, error: "Could not start checkout" };
    }
  },

  async status(reference) {
    const key = env("OPUSTACK_SECRET_KEY");
    if (!key) return { status: "pending" };

    try {
      const res = await fetch(
        `${OPUSTACK_BASE}/v1/transactions/verify/${encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${key}` },
          cache: "no-store",
          signal: AbortSignal.timeout(15_000),
        },
      );
      // Not found is a start that never reached them, not a refusal.
      if (!res.ok) return { status: "pending" };

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const data = (json?.data ?? {}) as Record<string, unknown>;
      const state = String(data.status ?? "").toLowerCase();

      if (state === "reversed") {
        // Refunded after approval. Never credits, and logged loudly because a
        // credit may already stand against it and only a human can undo that.
        console.error("[opustack] charge reversed after approval", reference);
        return { status: "failed" };
      }
      if (state && !["pending", "success", "failed"].includes(state)) {
        console.warn("[opustack] unmapped status", { reference, state });
      }

      // Pesewas. The gross is credited; their fee is the cost of collection.
      const paid = Number(data.amount) / 100;
      return {
        status: state === "success" ? "confirmed" : state === "failed" ? "failed" : "pending",
        paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
        paidCurrency: typeof data.currency === "string" ? data.currency : undefined,
      };
    } catch {
      return { status: "pending" };
    }
  },
};

// --------------------------------------------------------------- ShinobiPay

const SHINOBIPAY_BASE = "https://akwapayapi.onrender.com";

/** The id ShinobiPay minted for a charge, as the payment row remembers it. */
export const SHINOBIPAY_INTENT_KEY = "shinobipay_intent_id";

type ShinobiAnswer = { status: number; json: Record<string, unknown> | null } | null;

/** One create call. Null when their host did not answer in time. */
async function shinobipayCreate(key: string, reference: string, body: string): Promise<ShinobiAnswer> {
  try {
    const res = await fetch(`${SHINOBIPAY_BASE}/v1/payment_intents`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        // Our reference, so a replayed create returns the first answer instead
        // of ringing the handset a second time.
        "Idempotency-Key": reference,
      },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch (err) {
    console.error("[shinobipay] create did not answer", reference, err);
    return null;
  }
}

/**
 * ShinobiPay: Ghana mobile money, approved on the handset.
 *
 * Four things in their API shape this adapter:
 *
 *   - Amounts are whole pesewas, in and out. GHS 200 goes out as 20000; a
 *     decimal is refused with a 400.
 *   - A charge can only be asked after by their intent id, never by our
 *     reference, so the id is kept on the payment row. The webhook carries it
 *     too, which is how a row that never got one is repaired.
 *   - Every create needs an Idempotency-Key. Ours is the reference, and the
 *     same key with the same body replays the stored answer, so a create that
 *     went quiet is asked once more rather than given up on.
 *   - `unknown` is a gateway that went quiet, not a refusal. The customer may
 *     have been debited, so it stays pending here and is never re-charged.
 *
 * sk_test_ and sk_live_ keys share one host. The key decides the mode.
 */
const shinobipay: GatewayAdapter = {
  id: "shinobipay",
  label: "Mobile Money",
  async start({ reference, amount, currency, phone, email, network }) {
    const key = env("SHINOBIPAY_SECRET_KEY");
    if (!key) return { ok: false, error: "Mobile money is not available right now" };

    const body = JSON.stringify({
      amount: Math.round(amount * 100),
      currency: currency.toUpperCase(),
      method: "mobile_money",
      network: momoNetwork(network, phone),
      customer: { phone: localGhanaNumber(phone), ...(email ? { email } : {}) },
      reference,
      description: `Deposit ${reference}`,
      metadata: { reference },
    });

    let answer = await shinobipayCreate(key, reference, body);
    // Silence or a 5xx says nothing about whether the prompt went out. The
    // replay is safe by their idempotency rule and is the only way to learn
    // the intent id without waiting for the webhook.
    if (!answer || answer.status >= 500) answer = await shinobipayCreate(key, reference, body);

    // Still nothing, or the first create is still in flight on their side
    // (409). The handset may be ringing, so this goes to the poll and the
    // webhook rather than being called a failure.
    const inFlight =
      answer?.status === 409 &&
      !["duplicate_reference", "idempotency_key_reuse"].includes(
        String((answer.json?.error as Record<string, unknown> | undefined)?.code ?? ""),
      );
    if (!answer || answer.status >= 500 || inFlight) {
      console.error("[shinobipay] start unresolved", { reference, status: answer?.status ?? null });
      return { ok: true, awaitingPrompt: true };
    }

    const { status, json } = answer;
    const id = typeof json?.id === "string" ? json.id : null;
    const metadata = id ? { [SHINOBIPAY_INTENT_KEY]: id } : undefined;

    if (status >= 400 || !id) {
      const error = (json?.error ?? {}) as Record<string, unknown>;
      const code = String(error.code ?? "");
      console.error("[shinobipay] start refused", { reference, status, code, message: error.message });

      // A bad key, live mode not switched on, or a suspended account: the
      // operator's to fix, not something the player did.
      if (status === 401 || status === 403) {
        return { ok: false, metadata, error: "Deposits are being set up. Please try again shortly." };
      }
      if (status === 429 || code === "provider_unavailable") {
        return { ok: false, metadata, error: "The payment service is busy. Please try again in a minute." };
      }
      return {
        ok: false,
        metadata,
        error:
          code === "insufficient_funds"
            ? "There is not enough money in that wallet."
            : code === "invalid_number"
              ? "That mobile money number could not be found. Check it and try again."
              : code === "wrong_network"
                ? "That number is not on the network you picked. Choose the right network and try again."
                : code === "limit_exceeded"
                  ? "That amount is over your mobile money limit. Try a smaller amount."
                  : code === "customer_declined"
                    ? "That payment was cancelled on your phone."
                    : code === "customer_timeout"
                      ? "The approval prompt expired. Try again and approve it on your phone."
                      : "Could not start your payment. Please try again.",
      };
    }

    const state = String(json?.status ?? "").toLowerCase();
    if (state === "failed") {
      console.error("[shinobipay] charge failed at create", { reference, id });
      return { ok: false, metadata, error: "That payment did not go through. Try again." };
    }

    const next = (json?.next_action ?? {}) as Record<string, unknown>;
    const nextType = String(next.type ?? "");
    // Mobile money is normally a prompt. A redirect step is honoured if they
    // answer with one; an OTP step has no screen of ours, so their hosted
    // checkout finishes it.
    const hosted =
      nextType === "redirect" ? next.url : nextType === "submit_otp" ? json?.checkout_url : undefined;
    const redirectUrl = typeof hosted === "string" && /^https:\/\//.test(hosted) ? hosted : undefined;

    return { ok: true, metadata, redirectUrl, awaitingPrompt: !redirectUrl };
  },

  async status(reference, meta) {
    const key = env("SHINOBIPAY_SECRET_KEY");
    const id = meta?.[SHINOBIPAY_INTENT_KEY];
    // Without their id there is nothing to ask about. The webhook brings it.
    if (!key || typeof id !== "string" || !id) return { status: "pending" };

    try {
      const res = await fetch(`${SHINOBIPAY_BASE}/v1/payment_intents/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${key}` },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      // Rate limited, not found yet, or their host waking up: keep asking.
      if (!res.ok) return { status: "pending" };

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;

      // The id on the row can arrive by webhook, so the intent it names has to
      // be this deposit before its outcome is allowed to credit anything.
      if (typeof json?.reference === "string" && json.reference !== reference) {
        console.error("[shinobipay] intent belongs to another reference", { reference, id });
        return { status: "pending" };
      }

      const state = String(json?.status ?? "").toLowerCase();
      if (state && !["created", "requires_action", "processing", "succeeded", "failed", "unknown"].includes(state)) {
        console.warn("[shinobipay] unmapped status", { reference, id, state });
      }

      // Pesewas. `unknown` falls through to pending with everything else.
      const paid = Number(json?.amount) / 100;
      return {
        status: state === "succeeded" ? "confirmed" : state === "failed" ? "failed" : "pending",
        paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
        paidCurrency: typeof json?.currency === "string" ? json.currency : undefined,
      };
    } catch {
      return { status: "pending" };
    }
  },
};

// ----------------------------------------------------------- PayMultiGateway

const PAYMULTI_BASE = "https://paymultigateway.com/api/v1";

/** The id PayMultiGateway minted for a payment, as the payment row remembers it. */
export const PAYMULTI_PAYMENT_KEY = "paymulti_payment_id";

type PayMultiAnswer = { status: number; json: Record<string, unknown> | null } | null;

/** One create call. Null when their host did not answer in time. */
async function paymultiCreate(key: string, reference: string, body: string): Promise<PayMultiAnswer> {
  try {
    const res = await fetch(`${PAYMULTI_BASE}/payments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        // Our reference. The same key and body within a day replays the first
        // answer instead of ringing the handset a second time.
        "Idempotency-Key": reference,
      },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch (err) {
    console.error("[paymulti] create did not answer", reference, err);
    return null;
  }
}

/** One authenticated read. Null on anything but a 2xx with a JSON body. */
async function paymultiRead(key: string, path: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${PAYMULTI_BASE}${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;
  return (await res.json().catch(() => null)) as Record<string, unknown> | null;
}

/**
 * PayMultiGateway (https://paymultigateway.com/docs): Ghana mobile money,
 * approved on the handset.
 *
 * What in their API shapes this adapter:
 *
 *   - Amounts are whole pesewas, in and out. GHS 200 goes out as 20000.
 *   - A payment is asked after by their `pay_` id, which is kept on the payment
 *     row. When a start never heard back there is no id, so the status falls
 *     back to their list filtered by our reference.
 *   - Some wallets want an SMS code (`next_action.type` of `otp`). We have no
 *     screen for that, so the player is sent to their hosted checkout, which
 *     does, and comes back on `return_url`.
 *   - A payment closed as failed can still succeed: they keep checking the
 *     network for seven days. The webhook route re-asks about a failed row for
 *     that reason.
 *
 * sk_test_ and sk_live_ keys share one host. The key decides the mode.
 */
const paymulti: GatewayAdapter = {
  id: "paymulti",
  label: "Mobile Money",
  async start({ reference, amount, currency, phone, email, name, network, redirectUrl }) {
    const key = env("PAYMULTI_SECRET_KEY");
    if (!key) return { ok: false, error: "Mobile money is not available right now" };

    const body = JSON.stringify({
      amount: Math.round(amount * 100),
      currency: currency.toUpperCase(),
      reference,
      description: `Deposit ${reference}`,
      payment_method: {
        type: "mobile_money",
        // mtn / telecel / airteltigo, their spelling of the same three.
        network: momoNetwork(network, phone).toLowerCase(),
        phone: localGhanaNumber(phone),
      },
      customer: { phone: localGhanaNumber(phone), ...(name ? { name } : {}), ...(email ? { email } : {}) },
      return_url: redirectUrl,
      metadata: { reference },
    });

    let answer = await paymultiCreate(key, reference, body);
    // Silence or a 5xx says nothing about whether the prompt went out. The
    // replay is safe by their idempotency rule.
    if (!answer || answer.status >= 500) answer = await paymultiCreate(key, reference, body);

    // Still nothing. The handset may be ringing, so this goes to the poll and
    // the webhook rather than being called a failure.
    if (!answer || answer.status >= 500) {
      console.error("[paymulti] start unresolved", { reference, status: answer?.status ?? null });
      return { ok: true, awaitingPrompt: true };
    }

    const { status, json } = answer;
    const id = typeof json?.id === "string" ? json.id : null;
    const metadata = id ? { [PAYMULTI_PAYMENT_KEY]: id } : undefined;

    if (status >= 400 || !id) {
      const error = (json?.error ?? {}) as Record<string, unknown>;
      const code = String(error.code ?? "");
      console.error("[paymulti] start refused", {
        reference,
        status,
        code,
        param: error.param,
        message: error.message,
        requestId: error.request_id,
      });

      // A bad key, or live mode not switched on for the account: the
      // operator's to fix, not something the player did.
      if (status === 401 || status === 403) {
        return { ok: false, metadata, error: "Deposits are being set up. Please try again shortly." };
      }
      if (status === 429 || code === "connector_unavailable") {
        return { ok: false, metadata, error: "The payment service is busy. Please try again in a minute." };
      }
      return {
        ok: false,
        metadata,
        error:
          code === "amount_too_small"
            ? "That amount is too small for mobile money. Try a larger amount."
            : code === "amount_too_large"
              ? "That amount is over the mobile money limit. Try a smaller amount."
              : "Could not start your payment. Please try again.",
      };
    }

    const state = String(json?.status ?? "").toLowerCase();
    if (state === "failed" || state === "canceled") {
      const code = paymultiFailureCode(json);
      console.error("[paymulti] charge failed at create", { reference, id, code });
      return { ok: false, metadata, error: paymultiFailureMessage(code) };
    }

    const next = (json?.next_action ?? {}) as Record<string, unknown>;
    const checkout = typeof json?.checkout_url === "string" ? json.checkout_url : "";
    // Only an SMS-code step leaves our screen. An ordinary prompt is approved
    // on the handset while the deposit screen polls.
    const redirect = String(next.type ?? "") === "otp" && /^https:\/\//.test(checkout) ? checkout : undefined;

    return { ok: true, metadata, redirectUrl: redirect, awaitingPrompt: !redirect };
  },

  async status(reference, meta) {
    const key = env("PAYMULTI_SECRET_KEY");
    if (!key) return { status: "pending" };

    const id = meta?.[PAYMULTI_PAYMENT_KEY];

    try {
      let payment: Record<string, unknown> | null = null;
      if (typeof id === "string" && id) {
        payment = await paymultiRead(key, `/payments/${encodeURIComponent(id)}`);
      } else {
        // A start that never heard back kept no id. Their list takes our
        // reference, which is the only other way to find the payment.
        const list = await paymultiRead(key, `/payments?limit=5&reference=${encodeURIComponent(reference)}`);
        const rows = Array.isArray(list?.data) ? (list.data as Record<string, unknown>[]) : [];
        payment = rows.find((row) => row?.reference === reference) ?? null;
      }
      // Rate limited, not filed yet, or their host unreachable: keep asking.
      if (!payment) return { status: "pending" };

      // The id on the row can arrive by webhook, so the payment it names has
      // to be this deposit before its outcome is allowed to credit anything.
      if (typeof payment.reference === "string" && payment.reference !== reference) {
        console.error("[paymulti] payment belongs to another reference", { reference, id });
        return { status: "pending" };
      }

      const state = String(payment.status ?? "").toLowerCase();

      if (state === "refunded" || state === "partially_refunded") {
        // Money that arrived and was then sent back. It must not credit a row
        // that has not been credited yet, and it is logged loudly because a
        // credit may already stand against it and only a human can undo that.
        console.error("[paymulti] payment refunded", { reference, id, state });
        return { status: state === "refunded" ? "failed" : "pending" };
      }
      if (state && !["requires_payment_method", "processing", "succeeded", "failed", "canceled"].includes(state)) {
        console.warn("[paymulti] unmapped status", { reference, id, state });
      }

      // Pesewas. The gross is credited; their fee is the cost of collection.
      const paid = Number(payment.amount) / 100;
      return {
        status: state === "succeeded" ? "confirmed" : state === "failed" || state === "canceled" ? "failed" : "pending",
        paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
        paidCurrency: typeof payment.currency === "string" ? payment.currency : undefined,
      };
    } catch {
      return { status: "pending" };
    }
  },
};

/**
 * Why a payment failed. Their docs name `failure.message` but not where the
 * code sits, so the likely places are all read.
 */
function paymultiFailureCode(json: Record<string, unknown> | null): string {
  const failure = (json?.failure ?? {}) as Record<string, unknown>;
  return String(failure.code ?? json?.failure_code ?? "").toLowerCase();
}

function paymultiFailureMessage(code: string): string {
  switch (code) {
    case "insufficient_funds":
      return "There is not enough money in that wallet.";
    case "invalid_phone":
    case "invalid_wallet":
      return "That mobile money number could not be found. Check it and try again.";
    case "invalid_network":
      return "That number is not on the network you picked. Choose the right network and try again.";
    case "customer_declined":
    case "customer_canceled":
      return "That payment was cancelled on your phone.";
    case "prompt_expired":
      return "The approval prompt expired. Try again and approve it on your phone.";
    case "provider_error":
    case "network_unavailable":
      return "The payment service is busy. Please try again in a minute.";
    default:
      return "That payment did not go through. Try again.";
  }
}

// ------------------------------------------------------------------ PotPay

/**
 * PotPay now trades as Velora and moved its API here. The address it launched
 * on, api.potpay.online, was retired and answers nothing. POTPAY_API_BASE
 * overrides this if they move again: `/api` once, no trailing slash.
 */
function potpayBase(): string {
  return (env("POTPAY_API_BASE") ?? "https://elsemat.marketpaygh.online/api").replace(/\/+$/, "");
}

/**
 * What PotPay said was wrong, in a form fit to show a player. Their errors
 * arrive as `{ error: { message } }` or `{ detail }`.
 */
function potpayMessage(json: Record<string, unknown> | null): string {
  const error = json?.error;
  const raw =
    error && typeof error === "object"
      ? (error as Record<string, unknown>).message
      : (error ?? json?.detail ?? json?.message);
  return typeof raw === "string" ? raw.replace(/sk_(?:live|test)_\w+/gi, "").trim().slice(0, 200) : "";
}

/** What their rail takes in one GHS collection: whole cedis, 5 to 1,500. */
export const POTPAY_MIN = 5;
export const POTPAY_MAX = 1500;

/** The body of a PotPay answer, whether or not they wrap it in `data`. */
function potpayBody(json: Record<string, unknown> | null): Record<string, unknown> {
  const inner = json?.data;
  return inner && typeof inner === "object" && !Array.isArray(inner)
    ? { ...json, ...(inner as Record<string, unknown>) }
    : (json ?? {});
}

/**
 * PotPay, now Velora: Ghana mobile money behind a hosted checkout with an
 * SMS code.
 *
 * What in their API shapes this adapter:
 *
 *   - Initialize charges nothing. It texts the customer a code and answers
 *     with a checkout_url; the player enters the code there and then approves
 *     the prompt on the handset. So every deposit is a redirect.
 *   - Amounts are decimal cedis as a string ("200.00"), whole cedis only, and
 *     no more than 1,500 in one collection.
 *   - `domain` must be a hostname listed under Allowed domains in their
 *     dashboard, or the call is refused with a 403.
 *   - They take our own reference and answer to it, so nothing of theirs has
 *     to be remembered to ask after a charge later.
 *   - A start that times out is never sent again: their rule is to verify the
 *     original reference, not to open a second collection.
 */
const potpay: GatewayAdapter = {
  id: "potpay",
  label: "Mobile Money",
  async start({ reference, amount, currency, phone, name, redirectUrl }) {
    const key = env("POTPAY_SECRET_KEY");
    if (!key) return { ok: false, error: "Mobile money is not available right now" };

    let origin: URL;
    try {
      origin = new URL(redirectUrl);
    } catch {
      return { ok: false, error: "Mobile money is not available right now" };
    }

    if (!Number.isInteger(amount)) {
      return { ok: false, error: "Enter a whole amount, without pesewas." };
    }
    if (amount < POTPAY_MIN || amount > POTPAY_MAX) {
      return {
        ok: false,
        error: `Mobile money deposits are between GH₵${POTPAY_MIN} and GH₵${POTPAY_MAX.toLocaleString()} at a time.`,
      };
    }

    try {
      const res = await fetch(`${potpayBase()}/payments/initialize/`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          reference,
          amount: amount.toFixed(2),
          currency: currency.toUpperCase(),
          // The hostname approved in their dashboard. Ours unless a deployment
          // registered a different one.
          domain: env("POTPAY_DOMAIN") ?? origin.hostname,
          phone_number: localGhanaNumber(phone),
          customer_name: name || "Player",
          callback_url: `${origin.origin}/api/deposits/potpay`,
        }),
        cache: "no-store",
        // They ask for up to a minute: the call sends the SMS before answering.
        signal: AbortSignal.timeout(60_000),
      });

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const data = potpayBody(json);
      const checkout = typeof data.checkout_url === "string" ? data.checkout_url : "";
      const said = potpayMessage(json);

      // A refusal can still carry a checkout_url, so the status decides first.
      if (!res.ok || !/^https:\/\//.test(checkout)) {
        console.error("[potpay] start refused", { reference, status: res.status, message: said });
        // A bad key, or the account, domain or collections not approved: the
        // operator's to fix, not something the player did.
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: "Deposits are being set up. Please try again shortly." };
        }
        // Their own words for a bad number or amount, or a cooldown: these are
        // the player's to act on, and theirs say what to change.
        if (res.status === 429) {
          return { ok: false, error: said || "Too many attempts. Wait a minute, then try again." };
        }
        if (res.status === 400) {
          return {
            ok: false,
            error: said || "That mobile money number or amount was not accepted. Check them and try again.",
          };
        }
        return { ok: false, error: "The payment service is busy. Please try again in a minute." };
      }

      return { ok: true, redirectUrl: checkout, metadata: { checkout_url: checkout } };
    } catch (err) {
      // No checkout to send the player to, so there is nothing they can
      // approve. The reference is left for the reconcile sweep to verify.
      console.error("[potpay] start did not answer", reference, err);
      return { ok: false, error: "The payment service is busy. Please try again in a minute." };
    }
  },

  async status(reference) {
    const key = env("POTPAY_SECRET_KEY");
    if (!key) return { status: "pending" };

    try {
      const res = await fetch(`${potpayBase()}/payments/verify/${encodeURIComponent(reference)}/`, {
        headers: { Authorization: `Bearer ${key}` },
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      // Not found is a start that never reached them, not a refusal.
      if (!res.ok) return { status: "pending" };

      const data = potpayBody((await res.json().catch(() => null)) as Record<string, unknown> | null);

      // Their rule before any credit: the answer has to be about this order.
      if (typeof data.reference === "string" && data.reference !== reference) {
        console.error("[potpay] verify answered for another reference", { reference, got: data.reference });
        return { status: "pending" };
      }

      const state = String(data.status ?? "").toLowerCase();
      if (state && !["success", "pending", "failed", "otp_required", "processing"].includes(state)) {
        console.warn("[potpay] unmapped status", { reference, state });
      }

      // Decimal cedis, gross. Their 7% comes off our balance, not the player's.
      const paid = Number(data.amount);
      return {
        status: state === "success" ? "confirmed" : state === "failed" ? "failed" : "pending",
        paidAmount: Number.isFinite(paid) && paid > 0 ? paid : undefined,
        paidCurrency: typeof data.currency === "string" ? data.currency : undefined,
      };
    } catch {
      return { status: "pending" };
    }
  },
};

const manual: GatewayAdapter = {
  id: "manual",
  label: "Mobile money transfer",
  async start() {
    return { ok: true };
  },
  async status(): Promise<ChargeOutcome> {
    return { status: "pending" };
  },
};

const ADAPTERS: Record<Gateway, GatewayAdapter> = {
  flutterwave_momo: flutterwaveMomo,
  flutterwave_card: flutterwaveCard,
  webrabbit,
  theteller,
  pycue,
  alphapay,
  opustack,
  shinobipay,
  paymulti,
  potpay,
  manual,
};

/**
 * What a confirmed charge is actually worth.
 *
 * The rail's own figure wins whenever it gives one in the currency the deposit
 * was opened in. Everything else — a rail that reports nothing, a figure that
 * arrives in another currency — falls back to what the player asked for, which
 * is the best guess available and the behaviour that stood before.
 */
export function settledAmount(outcome: ChargeOutcome, requested: number, currency: string): number {
  const paid = outcome.paidAmount;
  if (!paid || !Number.isFinite(paid) || paid <= 0) return requested;
  if (outcome.paidCurrency && outcome.paidCurrency.toUpperCase() !== String(currency).toUpperCase()) {
    return requested;
  }
  // Never more than was asked for. A rail reporting above the request is
  // reporting the customer's debit with its own fee on top -- theTeller
  // answers 1.02 on a GHS 1 charge -- and that fee is the cost of collection,
  // not money that arrived for the player. Crediting it would hand out a few
  // pesewas of the operator's money on every single deposit.
  return Math.min(paid, requested);
}

export function adapterFor(gateway: Gateway): GatewayAdapter {
  return ADAPTERS[gateway] ?? manual;
}

export function allAdapters(): GatewayAdapter[] {
  return Object.values(ADAPTERS);
}
