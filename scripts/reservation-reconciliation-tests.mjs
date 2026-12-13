import assert from 'node:assert/strict';
import { reservationReconciliationPlan } from '../src/lib/reservationReconciliation.ts';

const nowMs = Date.parse('2026-09-05T18:00:00.000Z');

assert.deepEqual(
  reservationReconciliationPlan({
    transaction: { status: 'reserved', reservation_expires_at: '2026-09-05T17:59:59.000Z' },
    listingStatus: 'active',
    nowMs,
  }),
  { kind: 'expire_reserved', nextTransactionStatus: 'expired' },
);

assert.equal(
  reservationReconciliationPlan({
    transaction: { status: 'reserved', reservation_expires_at: '2026-09-05T18:30:00.000Z' },
    listingStatus: 'active',
    nowMs,
  }).kind,
  'none',
);

assert.deepEqual(
  reservationReconciliationPlan({
    transaction: { status: 'expired', reservation_expires_at: '2026-09-05T17:00:00.000Z' },
    listingStatus: 'active',
    nowMs,
  }),
  { kind: 'none', reason: 'expired_transaction_listing_unchanged' },
);

assert.deepEqual(
  reservationReconciliationPlan({
    transaction: {
      status: 'completed',
      buyer_confirmed_at: '2026-09-05T17:10:00.000Z',
      seller_confirmed_at: '2026-09-05T17:11:00.000Z',
    },
    listingStatus: 'active',
    nowMs,
  }),
  { kind: 'repair_completed_listing', nextListingStatus: 'sold_out' },
);

assert.equal(
  reservationReconciliationPlan({
    transaction: { status: 'completed', buyer_confirmed_at: '2026-09-05T17:10:00.000Z' },
    listingStatus: 'active',
    nowMs,
  }).kind,
  'none',
);

for (const status of ['meetup_scheduled', 'disputed', 'cancelled', 'no_show']) {
  const plan = reservationReconciliationPlan({
    transaction: { status, reservation_expires_at: '2026-09-05T17:00:00.000Z' },
    listingStatus: 'active',
    nowMs,
  });
  assert.equal(plan.kind, 'none', `${status} must not auto-expire`);
  assert.equal(plan.reason, 'status_not_auto_expirable');
}

assert.equal(
  reservationReconciliationPlan({ transaction: { status: 'reserved' }, listingStatus: 'active', nowMs }).reason,
  'reservation_expiry_missing_or_invalid',
);

console.log('PASS expired reserved transactions expire without mutating canonical listing');
console.log('PASS completed bilateral transactions repair listing to sold_out');
console.log('PASS scheduled meetups/disputes are never auto-expired');
console.log('PASS malformed expiry never triggers an automatic write plan');

// Treat runtime-deserialized clocks and dates as untrusted. A malformed
// timestamp must never create an automatic transaction expiry or sold-out
// repair plan even when it would be truthy in JavaScript.
for (const invalidClock of [Number.NaN, Infinity, -1, 0, 'invalid', null]) {
  assert.deepEqual(
    reservationReconciliationPlan({
      transaction: { status: 'reserved', reservation_expires_at: '2026-09-05T17:59:00.000Z' },
      listingStatus: 'active',
      nowMs: invalidClock,
    }),
    { kind: 'none', reason: 'reservation_clock_invalid' },
  );
}
for (const invalidExpiry of [null, false, '', '2026-02-31T17:00:00Z',
  '2026-09-05T25:00:00Z', '2026-09-05T17:00:00']) {
  assert.deepEqual(
    reservationReconciliationPlan({
      transaction: { status: 'reserved', reservation_expires_at: invalidExpiry },
      listingStatus: 'active', nowMs,
    }),
    { kind: 'none', reason: 'reservation_expiry_missing_or_invalid' },
  );
}
for (const invalidConfirmation of [false, 'yes', '2026-02-31T17:00:00Z',
  '2026-09-05T17:00:00', '2026-09-05T24:00:00Z']) {
  assert.deepEqual(
    reservationReconciliationPlan({
      transaction: {
        status: 'completed',
        buyer_confirmed_at: invalidConfirmation,
        seller_confirmed_at: '2026-09-05T17:11:00.000Z',
      },
      listingStatus: 'active', nowMs,
    }),
    { kind: 'none', reason: 'completed_requires_bilateral_confirmation' },
  );
}
assert.deepEqual(reservationReconciliationPlan(null), {
  kind: 'none', reason: 'reservation_input_invalid',
});
console.log('PASS invalid reservation clock, expiry, and bilateral timestamps never authorize a state repair');

// A valid timestamp format does not prove a confirmation has happened yet.
for (const buyer of ['2026-09-05T17:00:00Z', '2026-09-05T18:00:00Z', '2026-09-05T19:00:00Z', null, 'invalid']) {
  for (const seller of ['2026-09-05T17:00:00Z', '2026-09-05T18:00:00Z', '2026-09-05T19:00:00Z', null, 'invalid']) {
    for (const listingStatus of ['active', 'sold_out']) {
      const valid = [buyer, seller].every(value =>
        value === '2026-09-05T17:00:00Z' || value === '2026-09-05T18:00:00Z');
      const plan = reservationReconciliationPlan({
        transaction: { status: 'completed', buyer_confirmed_at: buyer, seller_confirmed_at: seller },
        listingStatus, nowMs,
      });
      if (!valid) assert.deepEqual(plan, { kind: 'none', reason: 'completed_requires_bilateral_confirmation' });
      else if (listingStatus === 'active') assert.deepEqual(plan, { kind: 'repair_completed_listing', nextListingStatus: 'sold_out' });
      else assert.deepEqual(plan, { kind: 'none', reason: 'completed_listing_already_sold' });
    }
  }
}
for (const invalidClock of [NaN, Infinity, 0, -1, null, 'invalid', 1.5]) {
  assert.deepEqual(reservationReconciliationPlan({
    transaction: { status: 'completed', buyer_confirmed_at: '2026-09-05T17:00:00Z', seller_confirmed_at: '2026-09-05T17:00:00Z' },
    listingStatus: 'active', nowMs: invalidClock,
  }), { kind: 'none', reason: 'reservation_clock_invalid' });
}
console.log('PASS future bilateral confirmations and invalid clocks never repair completed listings');

console.log('Reservation reconciliation tests: PASS');
