import { accountBytes } from './testnet.mjs';

export const WALLET_INPUT_LIMIT = 64 * 1024;
const algorithms = ['sr25519', 'ed25519'];
export const walletId = address => accountBytes(address).toString('hex');

async function keyring() {
  const [{ Keyring }, { cryptoWaitReady }] = await Promise.all([
    import('@polkadot/keyring'), import('@polkadot/util-crypto'),
  ]);
  await cryptoWaitReady();
  return new Keyring({ ss58Format: 42 });
}

function checkEncrypted(keystore, password) {
  if (typeof password !== 'string' || !password || Buffer.byteLength(password) > 1024) {
    throw new Error('Enter the wallet file password.');
  }
  const encoding = keystore?.encoding;
  if (String(encoding?.version) !== '3' || !Array.isArray(encoding.type) || encoding.type.join(',') !== 'scrypt,xsalsa20-poly1305' ||
      typeof keystore.encoded !== 'string' || keystore.encoded.length > WALLET_INPUT_LIMIT) {
    throw new Error('Choose a password-encrypted Substrate sr25519 or Ed25519 wallet export.');
  }
}

export async function unlockWallet(keystore, password, encryptedBatch = false) {
  const encoding = keystore?.encoding;
  const unencrypted = encryptedBatch && Array.isArray(encoding?.type) && encoding.type.join(',') === 'none';
  if (!unencrypted) checkEncrypted(keystore, password);
  if (!Array.isArray(encoding?.content) || encoding.content[0] !== 'pkcs8' || !algorithms.includes(encoding.content[1])) {
    throw new Error('Choose a Substrate sr25519 or Ed25519 account.');
  }
  let pair;
  try {
    pair = (await keyring()).addFromJson({
      address: keystore.address, encoded: keystore.encoded, encoding, meta: {},
    });
    pair.decodePkcs8(unencrypted ? undefined : password);
    const { signatureVerify } = await import('@polkadot/util-crypto');
    const check = Buffer.from('FLOP Console local key verification');
    if (!signatureVerify(check, pair.sign(check), accountBytes(pair.address)).isValid) throw new Error();
    return pair;
  } catch {
    pair?.lock();
    throw new Error('The wallet password is incorrect or the wallet file is damaged.');
  }
}

export async function importWallet({ address, file, sourcePassword, phrase }) {
  const expected = walletId(address);
  if (file) {
    let json;
    try {
      if (typeof file !== 'string' || Buffer.byteLength(file) > WALLET_INPUT_LIMIT) throw new Error();
      json = JSON.parse(file);
    } catch {
      throw new Error('Choose a SubWallet JSON export up to 64 KB.');
    }
    let encryptedBatch = false, entries = [json];
    if (json?.address === undefined && json?.encoded) {
      checkEncrypted(json, sourcePassword);
      const { cryptoWaitReady, jsonDecrypt } = await import('@polkadot/util-crypto');
      await cryptoWaitReady();
      let plaintext;
      try {
        plaintext = jsonDecrypt(json, sourcePassword);
        entries = JSON.parse(Buffer.from(plaintext).toString('utf8'));
        if (!Array.isArray(entries)) throw new Error();
        encryptedBatch = true;
      } catch {
        throw new Error('The SubWallet export password is incorrect or the file is damaged.');
      } finally {
        plaintext?.fill(0);
      }
    }
    const matching = entries.filter(entry => {
      try { return walletId(entry.address) === expected; } catch { return false; }
    });
    if (matching.length !== 1) throw new Error('The export must contain the funded FLOP Testnet account.');
    const pair = await unlockWallet(matching[0], sourcePassword, encryptedBatch);
    if (walletId(pair.address) === expected) return pair;
    pair.lock();
    throw new Error('The decrypted key does not match the funded FLOP Testnet address.');
  }

  const { mnemonicValidate } = await import('@polkadot/util-crypto');
  const words = typeof phrase === 'string' && phrase.length <= 512 ? phrase.trim().replace(/\s+/g, ' ') : '';
  if (!words || !mnemonicValidate(words)) throw new Error('Enter a valid SubWallet recovery phrase.');
  const ring = await keyring();
  for (const type of algorithms) {
    const pair = ring.addFromUri(words, {}, type);
    if (walletId(pair.address) === expected) return pair;
    pair.lock();
  }
  throw new Error('This recovery phrase does not match the funded address. Use its encrypted JSON export if the account was derived.');
}
