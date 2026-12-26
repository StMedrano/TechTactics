import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify, constants } from 'node:crypto';
import { createMspMembershipResolver } from '../src/services/mspMembership.js';

const issuer = 'https://identity.example.invalid';
const audience = 'msp-test';
const start = 1800000000;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const identity = { iss: issuer, aud: audience, sub: 'fixture-alice', account: 'fixture-account-a', mfa: true, iat: start, exp: start + 120 };
const selection = { account: 'fixture-account-a', tenant: 'a', site: 'east' };
const grant = { issuer, subject: 'fixture-alice', ...selection, identityActive: true, membershipActive: true, role: 'customer', revision: 'r1' };
// Test-only signer and verifier mirror the MSP fixture's RSA-PSS/SHA256 envelope.
// A live adapter must use reviewed standard identity middleware, not this test harness.
function token(claims = identity) {
  const payload = 'msp1.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
  return payload + '.' + sign('sha256', Buffer.from(payload), {
    key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32
  }).toString('base64url');
}
function verifyFixture(bearer) {
  const parts = bearer.split('.');
  if (parts.length !== 3 || parts[0] !== 'msp1' ||
      !verify('sha256', Buffer.from(parts.slice(0, 2).join('.')), {
        key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32
      }, Buffer.from(parts[2], 'base64url'))) return null;
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString());
}
const configured = options => createMspMembershipResolver({
  enabled: true, issuer, audience, verifyIdentity: verifyFixture,
  lookupMemberships: async () => [grant], now: () => start + 1, ...options
});

test('default off and missing trusted adapters deny without provider calls', async () => {
  let calls = 0;
  const verifyIdentity = () => { calls++; return identity; };
  assert.equal(await configured({ enabled: false, verifyIdentity })(token(), selection), null);
  assert.equal(await configured({ lookupMemberships: undefined, verifyIdentity })(token(), selection), null);
  assert.equal(await configured({ issuer: 'http://identity.example.invalid', verifyIdentity })(token(), selection), null);
  assert.equal(calls, 0);
});
test('signed stable identity and exact server membership produce only narrow scope', async () => {
  let selector;
  const resolve = configured({ lookupMemberships: async query => {
    selector = query;
    return [{ ...grant, email: 'ignored@example.invalid', internal: 'ignored' }];
  }});
  const result = await resolve(token(), { ...selection, role: 'admin' });
  assert.deepEqual(selector, { issuer, subject: identity.sub, account: identity.account, site: 'east' });
  assert.deepEqual(result, { issuer, subject: identity.sub, ...selection, role: 'customer', membershipRevision: 'r1', expiresAt: identity.exp });
  assert.ok(Object.isFrozen(result));
});
test('legacy, unsigned and tampered tokens never reach membership authority', async () => {
  let reads = 0;
  const resolve = configured({ lookupMemberships: () => { reads++; return [grant]; } });
  const parts = token().split('.');
  const forged = [parts[0], Buffer.from(JSON.stringify({ ...identity, sub: 'fixture-bob' })).toString('base64url'), parts[2]].join('.');
  for (const input of [null, { id: 'fixture-alice', role: 'admin' }, 'jwt.legacy.token', forged, 'x'.repeat(4097)]) {
    assert.equal(await resolve(input, selection), null);
  }
  assert.equal(reads, 0);
});
test('signed invalid assurance and times deny', async () => {
  const resolve = configured();
  for (const claims of [
    { ...identity, iss: 'https://wrong.example.invalid' }, { ...identity, aud: 'wrong' },
    { ...identity, mfa: false }, { ...identity, exp: start + 1 }, { ...identity, exp: start + 301 },
    { ...identity, iat: start + 2 }, { ...identity, sub: '' }, { ...identity, account: 'fixture-account-b' }
  ]) assert.equal(await resolve(token(claims), selection), null);
});
test('wrong tenant/site/account and same email across tenants cannot authorize', async () => {
  const resolve = configured();
  for (const scope of [{ ...selection, tenant: 'b' }, { ...selection, site: 'west' },
    { ...selection, account: 'fixture-account-b' }, null]) assert.equal(await resolve(token(), scope), null);
  assert.equal(await resolve(token({ ...identity, sub: 'fixture-bob', email: 'same@example.invalid' }), selection), null);
});
test('missing, ambiguous, inactive, wrong subject and unknown server roles deny', async () => {
  for (const records of [[], [grant, grant], [{ ...grant, identityActive: false }],
    [{ ...grant, membershipActive: false }], [{ ...grant, subject: 'fixture-bob' }],
    [{ ...grant, role: 'admin' }], [{ ...grant, revision: '' }],
    [{ ...grant, issuer: 'https://wrong.example.invalid' }]]) {
    assert.equal(await configured({ lookupMemberships: () => records })(token(), selection), null);
  }
});
test('revocation and membership role changes are checked per request', async () => {
  let current = [grant];
  const resolve = configured({ lookupMemberships: () => current });
  const bearer = token();
  assert.equal((await resolve(bearer, selection)).role, 'customer');
  current = [{ ...grant, membershipActive: false }];
  assert.equal(await resolve(bearer, selection), null);
  current = [{ ...grant, role: 'dispatcher', revision: 'r2' }];
  const result = await resolve(bearer, selection);
  assert.equal(result.role, 'dispatcher');
  assert.equal(result.membershipRevision, 'r2');
});
test('provider failure, expiry during lookup and backwards clock deny', async () => {
  const failure = () => { throw new Error('fixture provider unavailable'); };
  assert.equal(await configured({ verifyIdentity: failure })(token(), selection), null);
  assert.equal(await configured({ lookupMemberships: failure })(token(), selection), null);
  for (const later of [start + 120, start]) {
    let current = start + 1;
    const resolve = configured({ now: () => current, lookupMemberships: () => {
      current = later;
      return [grant];
    } });
    assert.equal(await resolve(token(), selection), null);
  }
});
