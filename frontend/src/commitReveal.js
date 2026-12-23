const BACKUP_FORMAT = "kitewell-commit-reveal";
const BACKUP_VERSION = 1;
const DEFAULT_SALT_BYTES = 32;
const MAX_RANDOM_BYTES = 65_536;
const HEX_32_BYTES = /^[0-9a-f]{64}$/i;

function assertString(value, name) {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string.`);
  }
}

/**
 * Render bytes as lowercase hexadecimal for display or contract arguments.
 *
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  let view;
  if (bytes instanceof ArrayBuffer) {
    view = new Uint8Array(bytes);
  } else if (bytes instanceof Uint8Array) {
    view = bytes;
  } else {
    throw new TypeError("Bytes must be a Uint8Array or ArrayBuffer.");
  }
  return Array.from(view, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Generate a hex-encoded salt using the browser's cryptographically secure RNG.
 *
 * @param {number} byteLength
 * @returns {string}
 */
export function generateSalt(byteLength = DEFAULT_SALT_BYTES) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > MAX_RANDOM_BYTES) {
    throw new RangeError(`Salt length must be between 1 and ${MAX_RANDOM_BYTES} bytes.`);
  }
  const secureCrypto = globalThis.crypto;
  if (!secureCrypto || typeof secureCrypto.getRandomValues !== "function") {
    throw new Error("A cryptographically secure random number generator is unavailable.");
  }
  const salt = new Uint8Array(byteLength);
  secureCrypto.getRandomValues(salt);
  return bytesToHex(salt);
}

/**
 * Hash UTF-8(salt) || UTF-8(value), matching byte32_commit_reveal.
 *
 * @param {string} salt
 * @param {string} value
 * @returns {Promise<string>} Lowercase hexadecimal SHA-256 digest.
 */
export async function computeCommitment(salt, value) {
  assertString(salt, "Salt");
  assertString(value, "Value");
  const cryptoProvider = globalThis.crypto;
  if (!cryptoProvider?.subtle || typeof cryptoProvider.subtle.digest !== "function") {
    throw new Error("Web Crypto SHA-256 is unavailable.");
  }

  const encoder = new TextEncoder();
  const saltBytes = encoder.encode(salt);
  const valueBytes = encoder.encode(value);
  const preimage = new Uint8Array(saltBytes.length + valueBytes.length);
  preimage.set(saltBytes);
  preimage.set(valueBytes, saltBytes.length);
  const digest = await cryptoProvider.subtle.digest("SHA-256", preimage);
  return bytesToHex(digest);
}

function validateBackupFields(backup) {
  if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
    throw new TypeError("Backup must be a JSON object.");
  }
  const expectedKeys = ["commitment", "contractId", "format", "salt", "slotId", "value", "version"];
  const actualKeys = Object.keys(backup).sort();
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new Error("Backup has an invalid shape.");
  }
  if (backup.format !== BACKUP_FORMAT || backup.version !== BACKUP_VERSION) {
    throw new Error("Backup format or version is unsupported.");
  }
  assertString(backup.salt, "Salt");
  assertString(backup.slotId, "Slot id");
  if (!backup.slotId.trim() || backup.slotId.length > 128) {
    throw new Error("Slot id must contain 1–128 characters.");
  }
  assertString(backup.value, "Value");
  assertString(backup.commitment, "Commitment");
  assertString(backup.contractId, "Contract id");
  if (!backup.contractId.trim()) throw new Error("Contract id is required.");
  if (!HEX_32_BYTES.test(backup.commitment)) {
    throw new Error("Commitment must be exactly 32 bytes of hexadecimal.");
  }
}

/**
 * Encode a validated, plaintext recovery backup. The returned JSON is not
 * stored or logged by this helper; callers are responsible for handling it.
 *
 * @param {{contractId: string, salt: string, slotId: string, value: string, commitment: string}} secrets
 * @returns {Promise<string>}
 */
export async function encodeCommitRevealBackup(secrets) {
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) {
    throw new TypeError("Backup data must be an object.");
  }
  assertString(secrets.salt, "Salt");
  assertString(secrets.slotId, "Slot id");
  if (!secrets.slotId.trim() || secrets.slotId.length > 128) {
    throw new Error("Slot id must contain 1–128 characters.");
  }
  assertString(secrets.value, "Value");
  assertString(secrets.commitment, "Commitment");
  assertString(secrets.contractId, "Contract id");
  if (!secrets.contractId.trim()) throw new Error("Contract id is required.");
  if (!HEX_32_BYTES.test(secrets.commitment)) {
    throw new Error("Commitment must be exactly 32 bytes of hexadecimal.");
  }
  const commitment = await computeCommitment(secrets.salt, secrets.value);
  if (commitment !== secrets.commitment.toLowerCase()) {
    throw new Error("Commitment does not match the salt and value.");
  }
  return JSON.stringify({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    contractId: secrets.contractId,
    salt: secrets.salt,
    slotId: secrets.slotId,
    value: secrets.value,
    commitment,
  });
}

/**
 * Decode and verify a recovery backup before returning its secret fields.
 *
 * @param {string} json
 * @returns {Promise<{contractId: string, salt: string, slotId: string, value: string, commitment: string}>}
 */
export async function decodeCommitRevealBackup(json) {
  assertString(json, "Backup");
  let backup;
  try {
    backup = JSON.parse(json);
  } catch {
    throw new Error("Backup must contain valid JSON.");
  }
  validateBackupFields(backup);
  const commitment = await computeCommitment(backup.salt, backup.value);
  if (commitment !== backup.commitment.toLowerCase()) {
    throw new Error("Backup commitment does not match the salt and value.");
  }
  return {
    salt: backup.salt,
    slotId: backup.slotId,
    contractId: backup.contractId,
    value: backup.value,
    commitment,
  };
}
