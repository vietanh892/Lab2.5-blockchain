import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Wallet, parseEther } from 'ethers';
import { loadArtifacts, startChain } from '../src/chain.mjs';
import { createClient, sendCall } from '../src/client.mjs';
import { digestFile, offerId, proveOffer, randomKey, randomNonce } from '../src/crypto.mjs';
import { startGateway } from '../src/gateway.mjs';

// A real transfer on the stopped test chain models spending the remaining ETH
// in another application. No test-only RPC is exposed by the gateway.
async function spendRemaining(dataDir, buyer, recipient, gasPrice) {
  const { default: ganache } = await import('ganache');
  const provider = ganache.provider({
    chain: { chainId: 31337, hardfork: 'shanghai' }, logging: { quiet: true },
    database: { dbPath: join(dataDir, 'chain') },
  });
  try {
    const rpc = (method, ...params) => provider.request({ method, params });
    const balance = BigInt(await rpc('eth_getBalance', buyer.address, 'latest'));
    const raw = await buyer.signTransaction({
      type: 0, chainId: 31337, nonce: Number(await rpc('eth_getTransactionCount', buyer.address, 'latest')),
      gasLimit: 21_000n, gasPrice, to: recipient, value: balance - 21_000n * gasPrice,
    });
    const receipt = await rpc('eth_getTransactionReceipt', await rpc('eth_sendRawTransaction', raw));
    assert.equal(receipt.status, '0x1');
    assert.equal(BigInt(await rpc('eth_getBalance', buyer.address, 'latest')), 0n);
  } finally {
    await provider.disconnect();
  }
}

test('R8 và ví hết ETH: operator trả phí, tiền về đúng buyer một lần', async t => {
  const [seller, bob, other] = Array.from({ length: 3 }, () => Wallet.createRandom());
  const dataDir = await mkdtemp(join(tmpdir(), 'refund-lab-'));
  const { escrow: { abi } } = await loadArtifacts();
  let chain, gateway, client;
  async function start(fund = []) {
    chain = await startChain({ dataDir, fund });
    gateway = await startGateway(chain, 0);
    client = createClient(gateway.url);
  }
  async function stop() {
    await gateway?.close();
    gateway = null;
    await chain?.close();
    chain = null;
  }
  t.after(async () => {
    await stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  await start([seller.address, bob.address, other.address]);
  const { address, relayer, gasPrice: gas } = await client.network();
  const gasPrice = BigInt(gas);
  const balance = async wallet => BigInt((await client.account(wallet)).balance);
  const tx = (wallet, method, args, options) => sendCall(client, abi, wallet, method, args, options);
  const price = parseEther('9.99');
  async function open(wallet, file) {
    const buyer = wallet.address, nonce = randomNonce(), digest = await digestFile(file), key = randomKey();
    const { length, keyHash, ciphertext, proof } = await proveOffer(file, {
      seller: seller.address, buyer, nonce, key, digest,
    });
    const terms = { buyer, nonce, length, digest, keyHash, price, deliveryBlocks: 5 };
    await tx(seller, 'createOffer', [terms, ciphertext, proof]);
    return { id: offerId(seller.address, buyer, nonce), key };
  }
  const x = await open(bob, Buffer.from([5]));
  const y = await open(other, Buffer.from([7, 0]));
  assert.equal(await balance(bob.address), parseEther('10'));
  const funded = await tx(bob, 'fund', [x.id], { value: price });
  const remaining = await balance(bob.address);
  assert.equal(remaining, parseEther('0.01') - gasPrice * BigInt(funded.gasUsed));
  assert.ok(remaining > 0n && remaining < parseEther('0.01'));
  await tx(other, 'fund', [y.id], { value: price });
  await assert.rejects(tx(seller, 'claim', [x.id, y.key]), /InvalidKey/);
  assert.equal(await balance(address), 2n * price);
  await assert.rejects(client.refund(x.id), /RefundTooEarly/);
  await assert.rejects(client.refund('0x' + '00'.repeat(32)), /InvalidState/);
  const invalid = await fetch(gateway.url + '/refund', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: x.id, to: seller.address, value: '1' }),
  });
  assert.equal(invalid.status, 400);
  const deadline = (await client.offer(x.id)).deadlineBlock;
  await stop();
  await spendRemaining(dataDir, other, seller.address, gasPrice);
  await start();
  assert.equal((await client.network()).address, address);
  assert.equal(await balance(other.address), 0n);
  while (await chain.block() < deadline - 1) await chain.mineBlock();
  const race = await Promise.allSettled([tx(seller, 'claim', [x.id, x.key]), client.refund(x.id)]);
  assert.deepEqual(race.map(r => r.reason?.message), ['ClaimExpired', 'RefundTooEarly']);
  assert.equal(await chain.block(), deadline - 1);
  await chain.mineBlock();
  const initial = await balance(relayer);
  const results = await Promise.allSettled([client.refund(x.id), client.refund(x.id)]);
  const successful = results.filter(r => r.status === 'fulfilled');
  assert.equal(successful.length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.message, 'InvalidState');
  const refund = successful[0].value;
  assert.equal(refund.blockNumber, deadline + 1);
  assert.equal(await balance(relayer), initial - BigInt(refund.gasUsed) * gasPrice);
  assert.equal(await balance(bob.address), remaining + price);
  assert.equal(await balance(address), price);
  assert.equal((await client.offer(x.id)).state, 'Refunded');
  assert.equal((await client.offer(y.id)).state, 'Funded');
  await assert.rejects(tx(seller, 'claim', [x.id, x.key]), /InvalidState/);
  await assert.rejects(tx(other, 'refund', [y.id]), /thiếu số dư/);
  const { stdout } = await promisify(execFile)(process.execPath, [
    'src/cli.mjs', 'refund', '--id', y.id, '--url', gateway.url,
  ]);
  const second = JSON.parse(stdout);
  assert.equal(await balance(relayer), initial - (BigInt(refund.gasUsed) + BigInt(second.gasUsed)) * gasPrice);
  assert.equal(await balance(other.address), price);
  assert.equal(await balance(address), 0n);
  assert.equal((await client.offer(y.id)).state, 'Refunded');
  await assert.rejects(client.refund(y.id), /InvalidState/);
});
