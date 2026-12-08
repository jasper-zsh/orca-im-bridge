import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const PKCS7_BLOCK_SIZE = 32;
const AES_KEY_BYTE_LENGTH = 32;
const AES_IV_BYTE_LENGTH = 16;
const ENCODING_AES_KEY_LENGTH = 43;
const RANDOM_PREFIX_BYTES = 16;
const MSG_LENGTH_BYTES = 4;

export class WeComCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WeComCryptoError';
  }
}

/**
 * Computes WeCom callback SHA-1 signature over sorted [token, timestamp, nonce, value].
 */
export function computeWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  value: string,
): string {
  const joined = [token, timestamp, nonce, value].sort().join('');
  return createHash('sha1').update(joined, 'utf8').digest('hex');
}

/**
 * Constant-time verification of a WeCom callback `msg_signature`.
 */
export function verifyWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  value: string,
  expectedSignature: string,
): boolean {
  if (!expectedSignature || !/^[0-9a-fA-F]{40}$/.test(expectedSignature.trim())) {
    return false;
  }
  const actual = Buffer.from(computeWeComSignature(token, timestamp, nonce, value), 'utf8');
  const expected = Buffer.from(expectedSignature.trim().toLowerCase(), 'utf8');
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

/**
 * Decodes WeCom's 43-character Base64 `EncodingAESKey` into a 32-byte AES-256 key.
 */
export function decodeWeComAesKey(encodingAesKey: string): Buffer {
  const trimmed = encodingAesKey.trim();
  if (trimmed.length !== ENCODING_AES_KEY_LENGTH) {
    throw new WeComCryptoError(
      `Invalid EncodingAESKey length: expected ${ENCODING_AES_KEY_LENGTH} characters`,
    );
  }
  const key = Buffer.from(`${trimmed}=`, 'base64');
  if (key.length !== AES_KEY_BYTE_LENGTH) {
    throw new WeComCryptoError(
      `Decoded AES key must be ${AES_KEY_BYTE_LENGTH} bytes (got ${key.length})`,
    );
  }
  return key;
}

/**
 * Applies WeCom's 32-byte block PKCS#7 padding.
 */
export function pkcs7Pad32(data: Buffer): Buffer {
  const remainder = data.length % PKCS7_BLOCK_SIZE;
  const padLen = remainder === 0 ? PKCS7_BLOCK_SIZE : PKCS7_BLOCK_SIZE - remainder;
  const padding = Buffer.alloc(padLen, padLen);
  return Buffer.concat([data, padding]);
}

/**
 * Validates and removes WeCom's 32-byte block PKCS#7 padding.
 */
export function pkcs7Unpad32(data: Buffer): Buffer {
  if (data.length === 0) {
    throw new WeComCryptoError('Decrypted payload is empty');
  }
  const padLen = data[data.length - 1]!;
  if (padLen < 1 || padLen > PKCS7_BLOCK_SIZE || padLen > data.length) {
    throw new WeComCryptoError(`Invalid PKCS#7 padding length: ${padLen}`);
  }
  for (let i = data.length - padLen; i < data.length; i += 1) {
    if (data[i] !== padLen) {
      throw new WeComCryptoError('Invalid PKCS#7 padding bytes');
    }
  }
  return data.subarray(0, data.length - padLen);
}

export interface EncryptWeComParams {
  encodingAesKey: string;
  corpId: string;
  plaintext: string;
  randomPrefix?: Buffer;
}

/**
 * Encrypts a plaintext payload (XML or echostr) according to WeCom WXBizMsgCrypt.
 */
export function encryptWeComMessage(params: EncryptWeComParams): string {
  const aesKey = decodeWeComAesKey(params.encodingAesKey);
  const iv = aesKey.subarray(0, AES_IV_BYTE_LENGTH);
  const randomPrefix = params.randomPrefix ?? randomBytes(RANDOM_PREFIX_BYTES);
  if (randomPrefix.length !== RANDOM_PREFIX_BYTES) {
    throw new WeComCryptoError(`randomPrefix must be ${RANDOM_PREFIX_BYTES} bytes`);
  }

  const msgBuf = Buffer.from(params.plaintext, 'utf8');
  const lenBuf = Buffer.alloc(MSG_LENGTH_BYTES);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(params.corpId, 'utf8');

  const packed = pkcs7Pad32(Buffer.concat([randomPrefix, lenBuf, msgBuf, corpBuf]));
  const cipher = createCipheriv('aes-256-cbc', aesKey, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(packed), cipher.final()]);
  return encrypted.toString('base64');
}

export interface DecryptWeComParams {
  encodingAesKey: string;
  corpId: string;
  encrypted: string;
}

/**
 * Decrypts a Base64 WeCom `Encrypt` / `echostr` payload and strictly verifies `CorpID`.
 */
export function decryptWeComMessage(params: DecryptWeComParams): string {
  const aesKey = decodeWeComAesKey(params.encodingAesKey);
  const iv = aesKey.subarray(0, AES_IV_BYTE_LENGTH);
  const cipherBuf = Buffer.from(params.encrypted.trim(), 'base64');
  if (cipherBuf.length === 0 || cipherBuf.length % 16 !== 0) {
    throw new WeComCryptoError('Invalid encrypted Base64 payload length');
  }

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-cbc', aesKey, iv);
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  } catch (error) {
    throw new WeComCryptoError(
      `AES-256-CBC decryption failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const unpadded = pkcs7Unpad32(decrypted);
  if (unpadded.length < RANDOM_PREFIX_BYTES + MSG_LENGTH_BYTES) {
    throw new WeComCryptoError('Decrypted payload is shorter than WeCom framing header');
  }

  const msgLen = unpadded.readUInt32BE(RANDOM_PREFIX_BYTES);
  const msgStart = RANDOM_PREFIX_BYTES + MSG_LENGTH_BYTES;
  const msgEnd = msgStart + msgLen;
  if (msgEnd > unpadded.length) {
    throw new WeComCryptoError('Decrypted message length exceeds payload bounds');
  }

  const msgBuf = unpadded.subarray(msgStart, msgEnd);
  const receiveIdBuf = unpadded.subarray(msgEnd);
  const expectedCorpBuf = Buffer.from(params.corpId, 'utf8');

  if (receiveIdBuf.length !== expectedCorpBuf.length || !timingSafeEqual(receiveIdBuf, expectedCorpBuf)) {
    throw new WeComCryptoError('WeCom receiveid/CorpID mismatch');
  }

  return msgBuf.toString('utf8');
}
