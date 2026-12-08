import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeWeComSignature,
  decodeWeComAesKey,
  decryptWeComMessage,
  encryptWeComMessage,
  parseWeComEncryptedEnvelope,
  parseWeComPlainMessage,
  pkcs7Pad32,
  pkcs7Unpad32,
  verifyWeComSignature,
} from '../src/adapters/wecom-app/index.js';

const TEST_AES_KEY = randomBytes(32).toString('base64').replace(/=+$/, '');
const TEST_CORP_ID = 'wwtestcorpid123456';
const TEST_TOKEN = 'test-callback-token-01';

describe('WeCom self-built app crypto & XML', () => {
  it('computes and verifies SHA-1 callback signatures in constant time', () => {
    const sig = computeWeComSignature(TEST_TOKEN, '1700000000', 'nonce123', 'encrypted-body');
    expect(sig).toMatch(/^[0-9a-f]{40}$/);
    expect(verifyWeComSignature(TEST_TOKEN, '1700000000', 'nonce123', 'encrypted-body', sig)).toBe(true);
    expect(verifyWeComSignature(TEST_TOKEN, '1700000000', 'nonce123', 'encrypted-body', sig.toUpperCase())).toBe(true);
    expect(verifyWeComSignature(TEST_TOKEN, '1700000000', 'nonce123', 'tampered', sig)).toBe(false);
    expect(verifyWeComSignature(TEST_TOKEN, '1700000000', 'nonce123', 'encrypted-body', 'not-hex')).toBe(false);
  });

  it('pads and unpads 32-byte PKCS#7 blocks across boundary lengths', () => {
    for (const len of [1, 15, 16, 31, 32, 33, 64]) {
      const input = randomBytes(len);
      const padded = pkcs7Pad32(input);
      expect(padded.length % 32).toBe(0);
      expect(padded.length).toBeGreaterThan(input.length);
      expect(pkcs7Unpad32(padded).equals(input)).toBe(true);
    }

    expect(() => pkcs7Unpad32(Buffer.from([1, 2, 3, 0]))).toThrow(/Invalid PKCS#7/);
    expect(() => pkcs7Unpad32(Buffer.from([1, 2, 5, 3]))).toThrow(/Invalid PKCS#7/);
  });

  it('round-trips AES-256-CBC WXBizMsgCrypt messages including UTF-8 Chinese XML', () => {
    const samples = [
      'a',
      'echostr-1234567890',
      '<xml><ToUserName><![CDATA[wwtestcorpid123456]]></ToUserName><FromUserName><![CDATA[alice]]></FromUserName><CreateTime>1700000001</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好，企微自建应用！]]></Content><MsgId>99887766</MsgId><AgentID>1000002</AgentID></xml>',
    ];

    for (const plaintext of samples) {
      const encrypted = encryptWeComMessage({
        encodingAesKey: TEST_AES_KEY,
        corpId: TEST_CORP_ID,
        plaintext,
      });
      const decrypted = decryptWeComMessage({
        encodingAesKey: TEST_AES_KEY,
        corpId: TEST_CORP_ID,
        encrypted,
      });
      expect(decrypted).toBe(plaintext);
    }
  });

  it('rejects mismatched CorpID and invalid EncodingAESKey length', () => {
    const encrypted = encryptWeComMessage({
      encodingAesKey: TEST_AES_KEY,
      corpId: TEST_CORP_ID,
      plaintext: 'hello',
    });

    expect(() =>
      decryptWeComMessage({
        encodingAesKey: TEST_AES_KEY,
        corpId: 'ww-wrong-corp',
        encrypted,
      }),
    ).toThrow(/CorpID mismatch/);

    expect(() => decodeWeComAesKey('too-short')).toThrow(/Invalid EncodingAESKey length/);
  });

  it('parses encrypted envelopes and plain messages while rejecting XXE', () => {
    const envelope = parseWeComEncryptedEnvelope(
      '<xml><ToUserName><![CDATA[ww1]]></ToUserName><AgentID><![CDATA[1000002]]></AgentID><Encrypt><![CDATA[abc123==]]></Encrypt></xml>',
    );
    expect(envelope).toEqual({
      toUserName: 'ww1',
      agentId: 1000002,
      encrypt: 'abc123==',
    });

    const plain = parseWeComPlainMessage(
      '<xml><ToUserName><![CDATA[ww1]]></ToUserName><FromUserName><![CDATA[user01]]></FromUserName><CreateTime>1700000010</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hello & world]]></Content><MsgId>12345</MsgId><AgentID>1000002</AgentID></xml>',
    );
    expect(plain.fromUserName).toBe('user01');
    expect(plain.content).toBe('hello & world');
    expect(plain.msgId).toBe('12345');
    expect(plain.agentId).toBe(1000002);

    expect(() =>
      parseWeComEncryptedEnvelope('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><xml><Encrypt>x</Encrypt></xml>'),
    ).toThrow(/DOCTYPE or ENTITY/);
  });
});
