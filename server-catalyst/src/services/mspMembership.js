// Unmounted MSP integration boundary. The verifier and authority must be trusted server adapters.
// Never pass a decoded JWT, req.user, browser state, or request headers as verified claims.
const roles = new Set(['customer', 'dispatcher', 'worker']);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(value);
const isToken = value => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const isUnix = value => Number.isSafeInteger(value) && value >= 0;
const deny = () => null;

// Default-off, never mounted from server.js, no implicit provider/legacy session fallback.
// verifyIdentity authenticates the exact bearer and returns issuer/audience/sub/account,
// MFA assurance and Unix issuance/expiry. lookupMemberships returns current records from
// an explicit server authority keyed by issuer, subject, account and site.
export function createMspMembershipResolver({
  enabled = false, issuer, audience, verifyIdentity, lookupMemberships,
  now = () => Math.floor(Date.now() / 1000)
} = {}) {
  let validIssuer = false;
  try {
    const parsed = new URL(issuer);
    validIssuer = parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
      !parsed.search && !parsed.hash && issuer.length <= 256;
  } catch { /* deny incomplete configuration */ }
  const configured = enabled === true && validIssuer && isId(audience) &&
    typeof verifyIdentity === 'function' && typeof lookupMemberships === 'function' && typeof now === 'function';

  return async function resolveMembership(token, selection) {
    if (!configured || !isToken(token)) return deny();
    try {
      const { account, tenant, site } = selection ?? {};
      if (![account, tenant, site].every(isId)) return deny();
      const identity = await verifyIdentity(token);
      const instant = now();
      if (!identity || identity.iss !== issuer || identity.aud !== audience ||
          !isId(identity.sub) || identity.account !== account || identity.mfa !== true ||
          !isUnix(instant) || !isUnix(identity.iat) || !isUnix(identity.exp) ||
          identity.iat > instant || identity.exp <= instant || identity.exp <= identity.iat ||
          identity.exp - identity.iat > 300) return deny();
      const { sub, iat, exp } = identity;
      const records = await lookupMemberships(Object.freeze({ issuer, subject: sub, account, site }));
      // Missing, duplicate, inactive or mismatched records cannot become authority.
      if (!Array.isArray(records) || records.length !== 1) return deny();
      const record = records[0];
      if (!record || record.issuer !== issuer || record.subject !== sub ||
          record.account !== account || record.tenant !== tenant || record.site !== site ||
          record.identityActive !== true || record.membershipActive !== true ||
          !roles.has(record.role) || !isId(record.revision)) return deny();
      const afterLookup = now();
      if (!isUnix(afterLookup) || afterLookup < instant || afterLookup < iat || afterLookup >= exp) return deny();
      // Do not forward identity/role claims, email, token or arbitrary provider fields.
      return Object.freeze({ issuer, subject: sub, account, tenant, site,
        role: record.role, membershipRevision: record.revision, expiresAt: exp });
    } catch {
      // Provider error or malformed input must not fall back to portal role/session.
      return deny();
    }
  };
}
