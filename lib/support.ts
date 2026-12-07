/**
 * Where a player reaches a person.
 *
 * Telegram is the support team's account and is always there, so no screen is
 * ever left without a contact. WhatsApp is shown beside it only on deployments
 * that set a number.
 */
export const SUPPORT_TELEGRAM =
  process.env.NEXT_PUBLIC_SUPPORT_TELEGRAM || "https://t.me/suportteam22betafro";

const whatsappNumber = (process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP ?? "").replace(/\D/g, "");

/** The wa.me link, or null when no number is configured. */
export const SUPPORT_WHATSAPP = whatsappNumber ? `https://wa.me/${whatsappNumber}` : null;
