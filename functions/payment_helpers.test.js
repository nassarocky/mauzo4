"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeAzamPayAccount,
  buildSubscriptionExternalId,
  durationSecondsToDays,
  azamPayProviderForPhone,
  resolveAzamPayProvider,
  friendlyAzamPayCheckoutMessage,
  describeAzamPayCheckoutFailure,
  AZAMPAY_TEMPORARY_FAILURE_MESSAGE,
  isRetryableAzamPayFailure,
  azamPayCheckoutWithRetry,
  AZAMPAY_PROVIDER_BY_PREFIX,
} = require("./payment_helpers");

// The exact body AzamPay returned for the intermittent failures.
const NOT_INITIATED = {
  success: false,
  transactionId: "null",
  message:
    "Your request could not be initiated. Please contact system admin. Error While sending the request",
  messageCode: 1000,
};
const ACCEPTED = {
  success: true,
  transactionId: "01a21c6b777f7641a97e46e28e295c3e",
  message: "Your request has been received and is being processed.",
  messageCode: 0,
};

/** Fake gateway: replies in order, records calls, and advances a fake clock. */
function fakeGateway(replies, { msPerCall = 500 } = {}) {
  const state = { calls: [], slept: [], clock: 1000 };
  let i = 0;
  return {
    state,
    now: () => state.clock,
    sleep: async (ms) => {
      state.slept.push(ms);
      state.clock += ms;
    },
    fetchImpl: async (url, init) => {
      state.calls.push({ url, init, body: JSON.parse(init.body) });
      state.clock += msPerCall;
      const reply = replies[Math.min(i, replies.length - 1)];
      i += 1;
      if (reply instanceof Error) throw reply;
      return { ok: true, status: 200, json: async () => reply };
    },
  };
}

function runCheckout(gw, overrides = {}) {
  return azamPayCheckoutWithRetry({
    fetchImpl: gw.fetchImpl,
    accessToken: "tok",
    buildPayload: (attempt) => ({
      accountNumber: "0765908208",
      amount: "1000",
      externalId: `ref_${attempt}`,
      provider: "Mpesa",
    }),
    sleep: gw.sleep,
    now: gw.now,
    ...overrides,
  });
}

test("normalizeAzamPayAccount converts common TZ formats to 07…", () => {
  assert.equal(normalizeAzamPayAccount("0765908208"), "0765908208");
  assert.equal(normalizeAzamPayAccount("+255765908208"), "0765908208");
  assert.equal(normalizeAzamPayAccount("255765908208"), "0765908208");
  assert.equal(normalizeAzamPayAccount("765908208"), "0765908208");
  assert.equal(normalizeAzamPayAccount(""), "");
});

test("buildSubscriptionExternalId is unique per call", () => {
  const a = buildSubscriptionExternalId({
    email: "shop@example.com",
    now: 1000,
  });
  const b = buildSubscriptionExternalId({
    email: "shop@example.com",
    now: 1000,
  });
  assert.match(a, /^sub_shopexamplecom_1000_/);
  assert.notEqual(a, b);
});

test("durationSecondsToDays maps packages", () => {
  assert.equal(durationSecondsToDays("604800"), 7);
  assert.equal(durationSecondsToDays(2592000), 30);
  assert.ok(Number.isNaN(durationSecondsToDays("")));
});

test("azamPayProviderForPhone maps TZ prefixes", () => {
  assert.equal(azamPayProviderForPhone("0765908208"), "Mpesa");
  assert.equal(azamPayProviderForPhone("0712345678"), "Tigo");
  assert.equal(azamPayProviderForPhone("0782345678"), "Airtel");
});

test("resolveAzamPayProvider ignores wrong client provider for known prefixes", () => {
  assert.equal(resolveAzamPayProvider("0765908208", "Tigo"), "Mpesa");
  assert.equal(resolveAzamPayProvider("0765908208", ""), "Mpesa");
  assert.equal(resolveAzamPayProvider("0765908208", undefined), "Mpesa");
  assert.equal(resolveAzamPayProvider("0712345678", "Mpesa"), "Tigo");
});

test("resolveAzamPayProvider falls back to client for unknown prefixes", () => {
  assert.equal(resolveAzamPayProvider("0551234567", "Azampesa"), "Azampesa");
  assert.equal(resolveAzamPayProvider("0551234567", ""), null);
  // TTCL (073) has no AzamPay provider, so the client value is all there is.
  assert.equal(resolveAzamPayProvider("0731234567", "Airtel"), "Airtel");
});

test("azamPayProviderForPhone maps the designated test numbers and 077", () => {
  assert.equal(azamPayProviderForPhone("0758422100"), "Mpesa");
  assert.equal(azamPayProviderForPhone("0653422101"), "Tigo");
  assert.equal(azamPayProviderForPhone("255653422101"), "Tigo");
  // 077 is the former Zantel range, now Honora (Tigo/Yas).
  assert.equal(azamPayProviderForPhone("0771234567"), "Tigo");
  assert.equal(azamPayProviderForPhone("+255771234567"), "Tigo");
  assert.equal(azamPayProviderForPhone("0621234567"), "Halopesa");
  assert.equal(azamPayProviderForPhone("0731234567"), null);
});

test("azamPayProviderForPhone covers every mapped prefix", () => {
  const expected = {
    Mpesa: ["072", "074", "075", "076", "079"],
    Tigo: ["065", "067", "070", "071", "077"],
    Airtel: ["066", "068", "069", "078"],
    Halopesa: ["061", "062", "063"],
  };
  for (const [provider, prefixes] of Object.entries(expected)) {
    for (const prefix of prefixes) {
      const local = `${prefix}1234567`;
      assert.equal(azamPayProviderForPhone(local), provider, local);
      // Same number written with the country code and without the leading 0.
      assert.equal(azamPayProviderForPhone(`+255${local.slice(1)}`), provider, local);
      assert.equal(azamPayProviderForPhone(local.slice(1)), provider, local);
    }
  }
  // The table holds exactly these prefixes and nothing else.
  assert.deepEqual(
    Object.keys(AZAMPAY_PROVIDER_BY_PREFIX).sort(),
    Object.values(expected).flat().sort()
  );
});

test("azamPayProviderForPhone leaves unsupported prefixes unmapped", () => {
  // 073: TTCL, no AzamPay provider. 060 reserved, 064 not operational.
  for (const prefix of ["060", "064", "073"]) {
    assert.equal(azamPayProviderForPhone(`${prefix}1234567`), null, prefix);
  }
  // For those, the customer's own selection is what gets sent.
  assert.equal(resolveAzamPayProvider("0731234567", "Mpesa"), "Mpesa");
  assert.equal(resolveAzamPayProvider("0731234567", "Tigo"), "Tigo");
  assert.equal(resolveAzamPayProvider("0731234567", "Azampesa"), "Azampesa");
});

test("066 is sent as Airtel whatever the app selected", () => {
  assert.equal(azamPayProviderForPhone("0661234567"), "Airtel");
  assert.equal(resolveAzamPayProvider("0661234567", "Mpesa"), "Airtel");
  assert.equal(resolveAzamPayProvider("0661234567", "Tigo"), "Airtel");
  assert.equal(resolveAzamPayProvider("255661234567", undefined), "Airtel");
  // An explicit Azampesa choice still wins.
  assert.equal(resolveAzamPayProvider("0661234567", "Azampesa"), "Azampesa");
});

test("resolveAzamPayProvider applies the new prefixes over an old app's default", () => {
  // Old app versions send Tigo by default whatever the number is.
  assert.equal(resolveAzamPayProvider("0721234567", "Tigo"), "Mpesa");
  assert.equal(resolveAzamPayProvider("0791234567", "Tigo"), "Mpesa");
  assert.equal(resolveAzamPayProvider("0701234567", "Mpesa"), "Tigo");
  assert.equal(resolveAzamPayProvider("0631234567", "Tigo"), "Halopesa");
});

test("resolveAzamPayProvider keeps an explicit Azampesa choice for any prefix", () => {
  assert.equal(resolveAzamPayProvider("0758422100", "Azampesa"), "Azampesa");
  assert.equal(resolveAzamPayProvider("0653422101", "Azampesa"), "Azampesa");
  // Normalised to the exact string AzamPay expects.
  assert.equal(resolveAzamPayProvider("0758422100", " azampesa "), "Azampesa");
  assert.equal(resolveAzamPayProvider("0758422100", "AZAMPESA"), "Azampesa");
});

test("resolveAzamPayProvider still overrides every other client choice", () => {
  // Old apps default to Tigo; that must keep resolving to the SIM's network.
  assert.equal(resolveAzamPayProvider("0758422100", "Tigo"), "Mpesa");
  assert.equal(resolveAzamPayProvider("0653422101", "Mpesa"), "Tigo");
  assert.equal(resolveAzamPayProvider("0771234567", "Halopesa"), "Tigo");
  assert.equal(resolveAzamPayProvider("0758422100", "Airtel"), "Mpesa");
  assert.equal(resolveAzamPayProvider("0758422100", undefined), "Mpesa");
});

test("friendlyAzamPayCheckoutMessage never calls Azampesa the wrong network", () => {
  // The reply AzamPay gave for Azampesa on a number it rejected.
  const msg = friendlyAzamPayCheckoutMessage(
    "Your request could not be initiated. Please contact system admin. ",
    { phone: "0758422100", provider: "Azampesa" }
  );
  assert.equal(msg, AZAMPAY_TEMPORARY_FAILURE_MESSAGE);
  assert.doesNotMatch(msg, /wrong network/i);
});

test("isRetryableAzamPayFailure does not retry rejections that carry a transaction", () => {
  // Airtel rejecting a number that is not on its network (seen 2026-11-27).
  assert.equal(
    isRetryableAzamPayFailure({
      success: false,
      transactionId: "01a21c8497aa",
      message:
        "Your request could not be initiated. Please contact system admin. Sender is not available in system",
      messageCode: 1000,
    }),
    false
  );
});

test("friendlyAzamPayCheckoutMessage explains network mismatch", () => {
  const msg = friendlyAzamPayCheckoutMessage(
    "Your request could not be initiated. Please contact system admin.",
    { phone: "0765908208", provider: "Tigo" }
  );
  assert.match(msg, /Mpesa/);
  assert.match(msg, /not Tigo/);
});

test("friendlyAzamPayCheckoutMessage treats a matching-network failure as temporary", () => {
  const msg = friendlyAzamPayCheckoutMessage(
    "Your request could not be initiated. Please contact system admin. Error While sending the request",
    { phone: "0765908208", provider: "Mpesa" }
  );
  assert.equal(msg, AZAMPAY_TEMPORARY_FAILURE_MESSAGE);
  assert.match(msg, /try again/i);
  // The number and network are not the problem — never suggest changing them.
  assert.doesNotMatch(msg, /another number/i);
  assert.doesNotMatch(msg, /contact system admin/i);
});

test("friendlyAzamPayCheckoutMessage hides the admin text for unknown prefixes too", () => {
  const msg = friendlyAzamPayCheckoutMessage(
    "Your request could not be initiated. Please contact system admin.",
    { phone: "0551234567", provider: "Azampesa" }
  );
  assert.equal(msg, AZAMPAY_TEMPORARY_FAILURE_MESSAGE);
});

test("friendlyAzamPayCheckoutMessage passes through specific gateway messages", () => {
  assert.equal(
    friendlyAzamPayCheckoutMessage("Insufficient balance", {
      phone: "0765908208",
      provider: "Mpesa",
    }),
    "Insufficient balance"
  );
  assert.equal(friendlyAzamPayCheckoutMessage("", {}), "Checkout failed");
});

test("describeAzamPayCheckoutFailure summarises without the full number", () => {
  const summary = describeAzamPayCheckoutFailure({
    payload: {
      accountNumber: "0765908208",
      amount: "5000",
      externalId: "sub_x_1_abc",
      provider: "Mpesa",
      additionalProperties: { email: "a@b.c", businessId: "biz1" },
    },
    httpStatus: 200,
    elapsedMs: 240,
    response: { success: false, messageCode: 1000, message: "Error While sending the request" },
  });
  assert.deepEqual(summary, {
    httpStatus: 200,
    elapsedMs: 240,
    provider: "Mpesa",
    account: "0765***208",
    amount: "5000",
    externalId: "sub_x_1_abc",
    hasBusinessId: true,
    messageCode: 1000,
    message: "Error While sending the request",
  });
  assert.equal(describeAzamPayCheckoutFailure().account, "");
});

test("isRetryableAzamPayFailure only matches the not-initiated reply", () => {
  assert.equal(isRetryableAzamPayFailure(NOT_INITIATED), true);
  assert.equal(isRetryableAzamPayFailure({ ...NOT_INITIATED, transactionId: null }), true);
  assert.equal(isRetryableAzamPayFailure({ ...NOT_INITIATED, transactionId: "" }), true);
  // A transaction ID means a push may be out - never retry.
  assert.equal(isRetryableAzamPayFailure({ ...NOT_INITIATED, transactionId: "01abc" }), false);
  assert.equal(isRetryableAzamPayFailure({ ...NOT_INITIATED, messageCode: 1001 }), false);
  assert.equal(
    isRetryableAzamPayFailure({ ...NOT_INITIATED, message: "Insufficient balance" }),
    false
  );
  assert.equal(isRetryableAzamPayFailure(ACCEPTED), false);
  assert.equal(isRetryableAzamPayFailure(null), false);
  assert.equal(isRetryableAzamPayFailure(undefined), false);
});

test("azamPayCheckoutWithRetry does not retry when the first attempt succeeds", async () => {
  const gw = fakeGateway([ACCEPTED]);
  const result = await runCheckout(gw);
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  assert.equal(gw.state.calls.length, 1);
  assert.deepEqual(gw.state.slept, []);
  assert.equal(gw.state.calls[0].url, "https://checkout.azampay.co.tz/azampay/mno/checkout");
  assert.equal(gw.state.calls[0].init.headers.Authorization, "Bearer tok");
});

test("azamPayCheckoutWithRetry retries a not-initiated reply with a fresh reference", async () => {
  const gw = fakeGateway([NOT_INITIATED, ACCEPTED]);
  const failed = [];
  const result = await runCheckout(gw, { onAttemptFailed: (a) => failed.push(a.attempts) });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.data.transactionId, ACCEPTED.transactionId);
  assert.deepEqual(gw.state.slept, [2000]);
  assert.deepEqual(
    gw.state.calls.map((c) => c.body.externalId),
    ["ref_1", "ref_2"]
  );
  assert.deepEqual(failed, [1]);
});

test("azamPayCheckoutWithRetry gives up after three not-initiated replies", async () => {
  const gw = fakeGateway([NOT_INITIATED]);
  const failed = [];
  const result = await runCheckout(gw, { onAttemptFailed: (a) => failed.push(a.attempts) });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.data.messageCode, 1000);
  assert.equal(gw.state.calls.length, 3);
  assert.deepEqual(gw.state.slept, [2000, 4000]);
  assert.deepEqual(failed, [1, 2, 3]);
});

test("azamPayCheckoutWithRetry does not retry other failures", async () => {
  const withTxn = fakeGateway([{ ...NOT_INITIATED, transactionId: "01abc" }, ACCEPTED]);
  const a = await runCheckout(withTxn);
  assert.equal(a.ok, false);
  assert.equal(withTxn.state.calls.length, 1);

  const specific = fakeGateway([
    { success: false, transactionId: "null", message: "Insufficient balance", messageCode: 2 },
    ACCEPTED,
  ]);
  const b = await runCheckout(specific);
  assert.equal(b.ok, false);
  assert.equal(specific.state.calls.length, 1);
  assert.deepEqual(specific.state.slept, []);
});

test("azamPayCheckoutWithRetry does not retry after a network error", async () => {
  const gw = fakeGateway([new Error("socket hang up"), ACCEPTED]);
  await assert.rejects(() => runCheckout(gw), /socket hang up/);
  // The request may have reached the gateway, so exactly one call is made.
  assert.equal(gw.state.calls.length, 1);
});

test("azamPayCheckoutWithRetry stops retrying once the time budget is used", async () => {
  // A 19s failed attempt plus the 2s delay would start the retry after 20s.
  const slow = fakeGateway([NOT_INITIATED, ACCEPTED], { msPerCall: 19000 });
  const result = await runCheckout(slow);
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 1);
  assert.equal(slow.state.calls.length, 1);

  // A 17s failed attempt still leaves room for one retry.
  const ok = fakeGateway([NOT_INITIATED, ACCEPTED], { msPerCall: 17000 });
  const second = await runCheckout(ok);
  assert.equal(second.ok, true);
  assert.equal(second.attempts, 2);
});
