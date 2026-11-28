import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const format = 'flop-console-wallet';
const version = 1;
const aad = Buffer.from(format + ':' + version);
export const BACKUP_MAX_BYTES = 4 * 1024 * 1024;

async function keyFor(password, salt) {
  if (typeof password !== 'string' || [...password].length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error('Use a backup password of at least 12 characters and at most 1,024 bytes.');
  }
  return derive(password, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoding');
  const bytes = Buffer.from(value, 'base64url');
  if (length !== undefined && bytes.length !== length) throw new Error('Invalid field size');
  return bytes;
}

export async function encryptBackup(payload, password) {
  const plain = Buffer.from(JSON.stringify(payload));
  if (plain.length > BACKUP_MAX_BYTES / 2) throw new Error('This wallet backup exceeds the supported file size.');
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = await keyFor(password, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      format, version,
      salt: salt.toString('base64url'), nonce: nonce.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url'),
    };
  } finally {
    key.fill(0);
    plain.fill(0);
  }
}

export async function decryptBackup(file, password) {
  if (typeof file !== 'string' || Buffer.byteLength(file) > BACKUP_MAX_BYTES) {
    throw new Error('Choose a FLOP Console wallet backup up to 4 MB.');
  }
  let salt, nonce, tag, ciphertext;
  try {
    const backup = JSON.parse(file);
    if (backup.format !== format || backup.version !== version) throw new Error('Unknown backup format');
    salt = decode(backup.salt, 16);
    nonce = decode(backup.nonce, 12);
    tag = decode(backup.tag, 16);
    ciphertext = decode(backup.ciphertext);
    if (ciphertext.length > BACKUP_MAX_BYTES / 2) throw new Error('Invalid file size');
  } catch {
    throw new Error('This file is not a supported FLOP Console wallet backup.');
  }
  const key = await keyFor(password, salt);
  let plain;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce).setAAD(aad).setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    throw new Error('The password is incorrect or the backup file has been damaged.');
  } finally {
    key.fill(0);
    plain?.fill(0);
  }
}
