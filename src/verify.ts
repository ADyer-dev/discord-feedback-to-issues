// discord signs every interaction with the application's ed25519 key over
// `timestamp + rawBody`. verification is mandatory: discord probes the endpoint
// with bad signatures and disables it if they are not rejected with 401.
// uses webcrypto (native in workers and node 20+) so there is no crypto dependency.

// reject signatures older/newer than this. discord does not require it, but it
// bounds replay of a captured request (a replayed modal submit = duplicate issue)
const MAX_SKEW_SECONDS = 300;

const HEX_PATTERN = /^[0-9a-f]+$/i;

// imported keys are cached per isolate; importKey on every request is wasted cpu
const keyCache = new Map<string, Promise<CryptoKey>>();

// returns null for malformed hex instead of throwing; callers treat it as unverified
export function hexToBytes(hex: string, expectedBytes: number): Uint8Array | null {
  if (hex.length !== expectedBytes * 2 || !HEX_PATTERN.test(hex)) return null;
  const bytes = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function importPublicKey(publicKeyHex: string, keyBytes: Uint8Array): Promise<CryptoKey> {
  let key = keyCache.get(publicKeyHex);
  if (!key) {
    key = crypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" }, false, ["verify"]);
    keyCache.set(publicKeyHex, key);
    // do not cache a rejected import, or one bad attempt poisons the isolate
    key.catch(() => keyCache.delete(publicKeyHex));
  }
  return key;
}

// true only when the signature is valid for this exact body and the timestamp is
// fresh. every failure mode (missing header, bad hex, bad key, stale, mismatch)
// returns false so the caller has a single 401 path and leaks no detail.
export async function verifyDiscordRequest(
  rawBody: string,
  signatureHex: string | null,
  timestamp: string | null,
  publicKeyHex: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!signatureHex || !timestamp) return false;

  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowMs / 1000 - ts) > MAX_SKEW_SECONDS) return false;

  const signature = hexToBytes(signatureHex, 64);
  const keyBytes = hexToBytes(publicKeyHex, 32);
  if (!signature || !keyBytes) return false;

  try {
    const key = await importPublicKey(publicKeyHex, keyBytes);
    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, signature, message);
  } catch {
    return false;
  }
}
