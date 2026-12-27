import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AbiCoder, getAddress, keccak256 } from 'ethers';
import { offerId, recoverFile } from './crypto.mjs';

// An immutable local record of approval, never a claim that funding succeeded.
export function approval(network, id, buyer, offer) {
  const { seller, terms, ciphertext } = offer;
  const order = offerId(seller, buyer, terms.nonce);
  if (network.chainId !== 31337 || order !== id.toLowerCase() || offer.id !== order ||
      getAddress(terms.buyer) !== getAddress(buyer)) {
    throw new Error('Sai mạng, ID hoặc ví người mua.');
  }
  return {
    chainId: network.chainId, contract: getAddress(network.address), id: order,
    seller: getAddress(seller), buyer: getAddress(buyer),
    nonce: String(terms.nonce), length: String(terms.length), keyHash: String(terms.keyHash),
    digest: String(terms.digest), price: String(terms.price), deliveryBlocks: String(terms.deliveryBlocks),
    ciphertextHash: keccak256(AbiCoder.defaultAbiCoder().encode(['uint256[32]'], [ciphertext])),
  };
}

export async function saveApproval(path, approved) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(approved), { flag: 'wx', mode: 0o600, flush: true });
    // Publish the complete record without overwriting a concurrent approval.
    await link(temp, path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!isDeepStrictEqual(approved, JSON.parse(await readFile(path, 'utf8')))) {
      throw new Error('Biên nhận hiện có không khớp điều khoản.');
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export async function downloadApproved(client, id, wallet, approved) {
  const network = await client.network();
  if (approved.id !== id.toLowerCase() || approved.chainId !== network.chainId ||
      approved.contract !== network.address || approved.buyer !== wallet.address) {
    throw new Error('Biên nhận không thuộc mạng, hợp đồng, ví hoặc ID này.');
  }
  const offer = await client.delivery(id, wallet, network);
  if (!isDeepStrictEqual(approved, approval(network, id, wallet.address, offer))) {
    throw new Error('Dữ liệu giao tệp không khớp biên nhận.');
  }
  return recoverFile(offer, BigInt(approved.digest));
}
