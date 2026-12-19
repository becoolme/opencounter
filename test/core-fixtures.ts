/** Event batches shared by the standalone-service and embedded-Core end-to-end tests. */
export function sharedCoreEvents(now: number) {
  const at = now - 60_000;
  return [
    {
      name: "core_checkout",
      ts: at,
      ok: true,
      value: 120,
      distinctId: "buyer-1",
      props: { plan: "pro", region: "eu" },
      idempotencyKey: "core-shared-checkout-1",
    },
    {
      name: "core_checkout",
      ts: at + 1_000,
      ok: false,
      reason: "card_declined",
      value: 95,
      distinctId: "buyer-2",
      props: { plan: "free", region: "us" },
      idempotencyKey: "core-shared-checkout-2",
    },
    {
      name: "core_signup",
      ts: at + 2_000,
      ok: true,
      distinctId: "buyer-1",
      props: { plan: "pro" },
      idempotencyKey: "core-shared-signup-1",
    },
  ];
}

export function sharedCoreInvalidEvents(now: number) {
  return [
    { name: "bad name!", ts: now - 60_000 },
    { name: "core_signup", ts: "not a time" },
  ];
}

export function sharedCoreConflictEvent(now: number) {
  return {
    ...sharedCoreEvents(now)[0]!,
    value: 999,
  };
}
