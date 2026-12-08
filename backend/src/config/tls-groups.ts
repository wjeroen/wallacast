import tls from 'tls';

/**
 * The key exchange of every outgoing TLS connection (fetch, https, the AI services' SDKs).
 * Imported first in index.ts, before anything can connect.
 *
 * OpenSSL 3.5 and newer offer the post-quantum hybrid X25519MLKEM768 first. A server without
 * it picked plain X25519 (DeepInfra on 2026-12-05), which the NSA advisory of 2 December 2026
 * casts doubt on. "*" sends a key share for P-384 too, so such a server takes P-384 instead
 * (tested on DeepInfra and archive.ph). X25519 and P-256 stay as a last resort for servers
 * with neither. Older OpenSSL knows neither the "*" syntax nor the hybrid, so it keeps its
 * own defaults.
 */
const PREFERRED_GROUPS = '*X25519MLKEM768:*P-384:X25519:P-256';

function opensslAtLeast(major: number, minor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(process.versions.openssl || '');
  if (!m) return false;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  return maj > major || (maj === major && min >= minor);
}

if (opensslAtLeast(3, 5)) {
  try {
    // Fails here, instead of on every connection later, when this OpenSSL refuses the list
    tls.createSecureContext({ ecdhCurve: PREFERRED_GROUPS });
    tls.DEFAULT_ECDH_CURVE = PREFERRED_GROUPS;
    console.log(`[TLS] Key exchange order ${PREFERRED_GROUPS} (OpenSSL ${process.versions.openssl})`);
  } catch (error: any) {
    console.warn(`[TLS] Keeping OpenSSL's default key exchange, it refused ${PREFERRED_GROUPS}: ${error?.message || error}`);
  }
} else {
  console.warn(`[TLS] OpenSSL ${process.versions.openssl} has no post-quantum key exchange, keeping its defaults`);
}
