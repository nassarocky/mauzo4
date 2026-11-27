"use strict";

/**
 * AzamPay MNO checkout expects a local TZ MSISDN like 07XXXXXXXX.
 * Accepts 2557…, +2557…, 7…, and 07….
 */
function normalizeAzamPayAccount(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("255") && d.length >= 12) {
    d = "0" + d.slice(3);
  } else if (d.length === 9 && (d.startsWith("6") || d.startsWith("7"))) {
    d = "0" + d;
  }
  return d;
}

/** Unique checkout reference — reusing a fixed id makes AzamPay reject later payments. */
function buildSubscriptionExternalId({ email, now = Date.now() } = {}) {
  const safe = String(email || "sub")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 24);
  const rand = Math.random().toString(36).slice(2, 8);
  return `sub_${safe || "pay"}_${now}_${rand}`;
}

function durationSecondsToDays(durationSeconds) {
  const secs = parseFloat(String(durationSeconds));
  if (!Number.isFinite(secs) || secs <= 0) return NaN;
  return secs / (60 * 60 * 24);
}

/**
 * TZ mobile prefix -> AzamPay provider (the mobile-money service of the
 * network that holds the range).
 *
 * Sources, checked 2026-11-27:
 * - TCRA national numbering plan as published by the ITU (1.XI.2024):
 *   Vodacom 74/75/76, Honora (Tigo, now Yas) 65/67/71/77, Airtel 68/69/78,
 *   Viettel (Halotel) 61/62. 077 is the former Zantel range.
 * - Newer ranges 70 (Honora), 72 and 79 (Vodacom), 63 (Viettel): TCRA plan
 *   v1.16 of June 2026 as reported by a secondary summary, and Google
 *   libphonenumber carrier data. The two agree; the TCRA PDF itself could
 *   not be opened to confirm.
 *
 * Mapped by decision rather than settled evidence:
 * - 066 -> Airtel, the owner's decision (2026-11-27). Sources disagree on
 *   it: the 2026 summary and libphonenumber say Airtel, while the 2024
 *   TCRA/ITU list says Vodacom. If 066 customers report failed payments,
 *   this is the first entry to re-check.
 *
 * Deliberately NOT mapped (the client's selection is used instead):
 * - 073: TTCL, whose wallet is T-Pesa. AzamPay has no provider for it
 *   (only Airtel, Tigo, Halopesa, Azampesa, Mpesa), so a 073 number can
 *   only pay through an explicit Azampesa choice.
 * - 060 (reserved) and 064 (assigned but not operational).
 *
 * Keep in sync with lib/utils/azampay_provider.dart.
 */
const AZAMPAY_PROVIDER_BY_PREFIX = {
  "072": "Mpesa",
  "074": "Mpesa",
  "075": "Mpesa",
  "076": "Mpesa",
  "079": "Mpesa",
  "065": "Tigo",
  "067": "Tigo",
  "070": "Tigo",
  "071": "Tigo",
  "077": "Tigo",
  "066": "Airtel",
  "068": "Airtel",
  "069": "Airtel",
  "078": "Airtel",
  "061": "Halopesa",
  "062": "Halopesa",
  "063": "Halopesa",
};

/**
 * Infer AzamPay provider from the TZ mobile prefix, or null when unknown.
 *
 * The prefix is the network a number was first issued on. A number ported to
 * another network keeps its prefix, so this can be wrong for ported numbers.
 * AzamPay requires the provider and does not detect it itself (verified
 * against the live API 2026-11-27: a missing provider is "Invalid request data").
 */
function azamPayProviderForPhone(raw) {
  const d = normalizeAzamPayAccount(raw);
  if (d.length < 3) return null;
  return AZAMPAY_PROVIDER_BY_PREFIX[d.slice(0, 3)] || null;
}

/** Azampesa is a wallet any number can hold, so it cannot be inferred from a prefix. */
const AZAMPESA_PROVIDER = "Azampesa";

function isAzampesaChoice(clientProvider) {
  return String(clientProvider || "").trim().toLowerCase() === "azampesa";
}

/**
 * Decide which provider to send to AzamPay.
 *
 * 1. An explicit Azampesa choice is kept: it is not tied to a prefix, and no
 *    app version selects it by default, so honouring it is safe for old apps.
 * 2. Otherwise the MSISDN prefix wins and the client value is ignored, so old
 *    apps that default to Tigo still send the right network.
 * 3. For unknown prefixes, fall back to whatever the client sent.
 */
function resolveAzamPayProvider(phone, clientProvider) {
  if (isAzampesaChoice(clientProvider)) return AZAMPESA_PROVIDER;
  const detected = azamPayProviderForPhone(phone);
  if (detected) return detected;
  const fallback = String(clientProvider || "").trim();
  return fallback || null;
}

const AZAMPAY_TEMPORARY_FAILURE_MESSAGE =
  "The payment service is not responding right now. Please wait a minute and try again.";

/**
 * Rewrite AzamPay's vague "contact system admin" (messageCode 1000) reply.
 *
 * Measured 2026-11-27: identical requests (same number, network and amount)
 * returned this error on roughly half of attempts and succeeded on the rest,
 * so when the network already matches the number it is a gateway-side
 * failure. Do not tell the payer to change their number or network.
 */
function friendlyAzamPayCheckoutMessage(rawMessage, { phone, provider } = {}) {
  const msg = String(rawMessage || "").trim();
  const expected = azamPayProviderForPhone(phone);
  const selected = String(provider || "").trim();
  const looksGeneric =
    /contact system admin/i.test(msg) ||
    /could not be initiated/i.test(msg) ||
    /error while sending/i.test(msg);
  if (!looksGeneric) return msg || "Checkout failed";
  // Azampesa is valid for any prefix, so it is never a "wrong network".
  if (expected && selected && expected !== selected && !isAzampesaChoice(selected)) {
    return `Wrong network for ${normalizeAzamPayAccount(phone)}. Use ${expected}, not ${selected}.`;
  }
  return AZAMPAY_TEMPORARY_FAILURE_MESSAGE;
}

/** Log-safe summary of a failed checkout: what was sent and how AzamPay answered. */
function describeAzamPayCheckoutFailure({ payload, httpStatus, elapsedMs, response } = {}) {
  const account = String((payload && payload.accountNumber) || "");
  const props = (payload && payload.additionalProperties) || {};
  return {
    httpStatus,
    elapsedMs,
    provider: payload && payload.provider,
    // Keep the network prefix for diagnosis, hide the middle of the number.
    account: account.length >= 7 ? `${account.slice(0, 4)}***${account.slice(-3)}` : account,
    amount: payload && payload.amount,
    externalId: payload && payload.externalId,
    hasBusinessId: Boolean(props.businessId),
    messageCode: response && response.messageCode,
    message: response && response.message,
  };
}

const AZAMPAY_MNO_CHECKOUT_URL = "https://checkout.azampay.co.tz/azampay/mno/checkout";

/**
 * True only when AzamPay explicitly reports that the request never started:
 * messageCode 1000, the "could not be initiated / error while sending" text,
 * and no transaction ID. Anything else (a transaction ID, a different code,
 * a specific message) is not retried, because a push may already be out.
 */
function isRetryableAzamPayFailure(response) {
  if (!response || response.success) return false;
  const txn = String(response.transactionId == null ? "" : response.transactionId)
    .trim()
    .toLowerCase();
  const noTransaction = txn === "" || txn === "null";
  const notInitiated =
    Number(response.messageCode) === 1000 &&
    /could not be initiated|error while sending/i.test(String(response.message || ""));
  return noTransaction && notInitiated;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST an MNO checkout, retrying when AzamPay says the request was not
 * initiated (see isRetryableAzamPayFailure). Measured 2026-11-27: identical
 * requests failed that way about half the time and succeeded on a repeat.
 *
 * - buildPayload(attempt) is called per attempt so each gets a fresh externalId.
 * - A thrown error (network failure, non-JSON reply) is NOT retried: the
 *   request may have reached the gateway, and a retry could double-prompt.
 * - No new attempt starts once startBudgetMs has passed, so a slow gateway
 *   cannot push the function past its timeout.
 *
 * Returns the last attempt: { ok, httpStatus, data, payload, attempts, elapsedMs }.
 */
async function azamPayCheckoutWithRetry({
  fetchImpl,
  accessToken,
  buildPayload,
  maxAttempts = 3,
  retryDelaysMs = [2000, 4000],
  startBudgetMs = 20000,
  sleep = defaultSleep,
  now = Date.now,
  onAttemptFailed,
} = {}) {
  const startedAt = now();
  let last = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const payload = buildPayload(attempt);
    const attemptStartedAt = now();
    const res = await fetchImpl(AZAMPAY_MNO_CHECKOUT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-API-Key": "none",
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    last = {
      ok: Boolean(res.ok && data && data.success),
      httpStatus: res.status,
      data,
      payload,
      attempts: attempt,
      elapsedMs: now() - attemptStartedAt,
    };
    if (last.ok) return last;
    if (onAttemptFailed) onAttemptFailed(last);

    const delay =
      retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] || 0;
    const withinBudget = now() - startedAt + delay <= startBudgetMs;
    if (attempt >= maxAttempts || !isRetryableAzamPayFailure(data) || !withinBudget) {
      return last;
    }
    await sleep(delay);
  }
  return last;
}

module.exports = {
  AZAMPAY_PROVIDER_BY_PREFIX,
  isRetryableAzamPayFailure,
  azamPayCheckoutWithRetry,
  normalizeAzamPayAccount,
  buildSubscriptionExternalId,
  durationSecondsToDays,
  azamPayProviderForPhone,
  resolveAzamPayProvider,
  friendlyAzamPayCheckoutMessage,
  describeAzamPayCheckoutFailure,
  AZAMPAY_TEMPORARY_FAILURE_MESSAGE,
};
