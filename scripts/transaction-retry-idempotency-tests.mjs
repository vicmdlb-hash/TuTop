import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isRecoverableTransactionRetryError, transactionMatchesOfferRetry } from '../src/lib/transactionRetry.ts';

const expected = {
  listingId: 'listing-1',
  chatId: 'chat-1',
  buyerId: 'buyer-a',
  sellerId: 'seller-a',
  offerId: 'offer-a',
  amountMxn: 125,
};
const existing = {
  listing_id: 'listing-1',
  chat_id: 'chat-1',
  buyer_id: 'buyer-a',
  seller_id: 'seller-a',
  accepted_offer_id: 'offer-a',
  agreed_amount_mxn: 125,
  status: 'reserved',
};
assert.equal(transactionMatchesOfferRetry(existing, expected), true);
assert.equal(transactionMatchesOfferRetry({ ...existing, accepted_offer_id: 'offer-b' }, expected), false);
assert.equal(transactionMatchesOfferRetry({ ...existing, buyer_id: 'buyer-b' }, expected), false);
assert.equal(transactionMatchesOfferRetry({ ...existing, listing_id: 'listing-2' }, expected), false);
assert.equal(transactionMatchesOfferRetry({ ...existing, agreed_amount_mxn: 126 }, expected), false);
assert.equal(transactionMatchesOfferRetry({ ...existing, status: 'cancelled' }, expected), false);
assert.equal(transactionMatchesOfferRetry({ ...existing, status: 'meetup_scheduled' }, expected), true);
assert.equal(transactionMatchesOfferRetry({ ...existing, status: 'completed' }, expected), true);

assert.equal(isRecoverableTransactionRetryError(new Error('LISTING_ALREADY_RESERVED')), true);
assert.equal(isRecoverableTransactionRetryError(new Error('ALREADY_EXISTS')), true);
assert.equal(isRecoverableTransactionRetryError(new Error('FAILED_PRECONDITION')), true);
assert.equal(isRecoverableTransactionRetryError(new Error('PERMISSION_DENIED')), true);
assert.equal(isRecoverableTransactionRetryError(new Error('409 conflict')), true);
assert.equal(isRecoverableTransactionRetryError(new TypeError('fetch failed')), true);
assert.equal(isRecoverableTransactionRetryError(new Error('UNAVAILABLE')), true);
assert.equal(isRecoverableTransactionRetryError(new Error('INVALID_ARGUMENT')), false);
assert.equal(isRecoverableTransactionRetryError(new Error('TRANSACTION_ACTION_DENIED')), false);

const backend = fs.readFileSync('src/services/canonicalTransactionRetryBackend.ts', 'utf8');
const bridge = fs.readFileSync('src/services/nationalBackendCanonicalBridge.ts', 'utf8');
assert.match(backend, /tx-\$\{offer\.id\}/);
assert.match(backend, /transactionMatchesOfferRetry/);

// Source readback: the actual retry path must use the same strict RFC3339
// expiry parser as initial offer creation. A malformed expiry is NOT fresh.
const strictRetry = backend.slice(backend.indexOf('function assertNotExpired('),
  backend.indexOf('\nasync function loadStoredOffer(', backend.indexOf('function assertNotExpired(')));
assert.match(strictRetry, /assertFreshOfferExpiry\(offer\.expires_at\)/);
assert.doesNotMatch(strictRetry, /Date\.parse\(/);
const { assertFreshOfferExpiry, parseStrictIsoTimestamp } = await import('../src/lib/transactionRetry.ts');
for (const value of [
  null, '', '2026-02-31T18:00:00Z', '2026-09-05T25:01:00Z',
  '2026-09-05T18:00:00', 'arbitrary',
]) {
  assert.equal(parseStrictIsoTimestamp(value), null);
  assert.throws(() => assertFreshOfferExpiry(value, 1_800_000_000_000), /OFFER_EXPIRY_INVALID/);
}
assert.doesNotThrow(() => assertFreshOfferExpiry(undefined, 1_800_000_000_000));
console.log('PASS transaction retry rejects invalid dates rather than assuming fresh offer');


assert.match(backend, /throw originalError/);
assert.match(bridge, /acceptOfferAndCreateTransaction: canonicalTransactionRetryBackend\.acceptOfferAndCreateTransaction/);
assert.match(bridge, /createTransactionFromAcceptedOffer: canonicalTransactionRetryBackend\.createTransactionFromAcceptedOffer/);

console.log('PASS retry recovery accepts only exact deterministic transaction match');
console.log('PASS competing offer/listing/buyer/amount cannot be mistaken for prior commit');
console.log('PASS Firestore conflict/uncertain statuses only enter exact recovery path');
console.log('PASS V2 bridge routes reservation creation through safe recovery wrapper');
// Canonical retry identity cannot coerce values or round a malformed amount into a match.
for (const amount of ['125', 125.001, 125.004, null, [], [125], true, NaN, Infinity, 0, -1, 1_000_001]) {
  assert.equal(transactionMatchesOfferRetry({ ...existing, agreed_amount_mxn: amount }, expected), false);
  assert.equal(transactionMatchesOfferRetry(existing, { ...expected, amountMxn: amount }), false);
}
for (const status of ['reserved', 'meetup_scheduled', 'completed', 'cancelled', ['reserved'], null, {}]) {
  assert.equal(transactionMatchesOfferRetry({ ...existing, status }, expected),
    ['reserved', 'meetup_scheduled', 'completed'].includes(status));
}
for (const amount of [1, 1.01, 125, 125.99, 1_000_000]) {
  assert.equal(transactionMatchesOfferRetry({ ...existing, agreed_amount_mxn: amount }, { ...expected, amountMxn: amount }), true);
}
for (const field of ['listingId', 'chatId', 'buyerId', 'sellerId', 'offerId']) {
  for (const value of ['', ' ', null, {}]) {
    assert.equal(transactionMatchesOfferRetry(existing, { ...expected, [field]: value }), false);
  }
}
for (const clock of [NaN, Infinity, 0, -1, null, '123', 1.5]) {
  assert.throws(() => assertFreshOfferExpiry(undefined, clock), /OFFER_CLOCK_INVALID/);
  assert.throws(() => assertFreshOfferExpiry('2026-12-01T01:00:00Z', clock), /OFFER_CLOCK_INVALID/);
}
console.log('PASS malformed retry amounts, identity, status and clock fail closed');

console.log('Transaction retry idempotency tests: PASS');
