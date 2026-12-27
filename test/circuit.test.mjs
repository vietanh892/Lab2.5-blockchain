import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPoseidon } from 'circomlibjs';
import { wtns } from 'snarkjs';
import { FIELD, digestFile, proveOffer } from '../src/crypto.mjs';

test('Prover từ chối khóa ngoài miền và mạch tự chặn khóa 0', async () => {
  const file = Buffer.alloc(0);
  const digest = await digestFile(file);
  const params = { seller: 1n, buyer: 2n, nonce: 3n, digest };
  for (const key of [-1n, 0n, FIELD, FIELD + 1n]) {
    await assert.rejects(proveOffer(file, { ...params, key }), /ngoài miền/);
  }

  // Bypass the JS guard with otherwise valid empty-file witnesses.
  const poseidon = await buildPoseidon();
  const hash = inputs => poseidon.F.toObject(poseidon(inputs));
  const context = hash([params.seller, params.buyer, params.nonce]);
  function witness(key) {
    const ciphertext = Array.from({ length: 32 }, (_, i) => hash([key, context, BigInt(i)]));
    return wtns.calculate({
      ...params, length: 0, words: Array(32).fill(0), key, keyHash: hash([key]), ciphertext,
    }, 'build/file-sale_js/file-sale.wasm', { type: 'mem' });
  }
  await witness(1n);
  await witness(FIELD - 1n);
  await assert.rejects(witness(0n), /Assert Failed|Error in template/i);
});
