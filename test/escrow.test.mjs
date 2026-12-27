import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrowserProvider, ContractFactory, Wallet, parseEther } from 'ethers';
import { poseidonContract } from 'circomlibjs';
import { loadArtifacts, startChain } from '../src/chain.mjs';
import { FIELD, digestFile, offerId, proveOffer, randomNonce, recoverFile } from '../src/crypto.mjs';

test('EVM độc lập: claim ở D−1, refund ở D, từ chối claim tại D và D+1', async t => {
  const { default: ganache } = await import('ganache');
  const dataDir = await mkdtemp(join(tmpdir(), 'escrow-evm-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const wallets = Array.from({ length: 3 }, () => Wallet.createRandom());
  await writeFile(join(dataDir, 'operator.json'), JSON.stringify({ privateKey: wallets[0].privateKey }), { mode: 0o600 });
  const provider = ganache.provider({
    chain: { chainId: 31337, hardfork: 'shanghai' }, logging: { quiet: true },
    database: { dbPath: join(dataDir, 'chain') },
    wallet: { accounts: wallets.map(w => ({ secretKey: w.privateKey, balance: parseEther('10') })) },
  });
  const web = new BrowserProvider(provider, undefined, { cacheTimeout: -1 });
  const rpc = (method, ...params) => provider.request({ method, params });
  try {
    const [op, alice, bob] = await Promise.all([0, 1, 2].map(i => web.getSigner(i)));
    const { escrow, verifier } = await loadArtifacts();
    const deploy = async (abi, code, ...args) =>
      (await new ContractFactory(abi, code, op).deploy(...args)).waitForDeployment();
    const hasher = await deploy(poseidonContract.generateABI(1), poseidonContract.createCode(1));
    const verifierContract = await deploy(verifier.abi, verifier.evm.bytecode.object);
    const beforeDeploy = await rpc('evm_snapshot');
    const sale = await deploy(escrow.abi, escrow.evm.bytecode.object, verifierContract.target, hasher.target);
    const file = Buffer.alloc(0), digest = await digestFile(file);
    const seller = alice.address, buyer = bob.address, key = FIELD - 1n, nonce = randomNonce();
    const id = offerId(seller, buyer, nonce), price = parseEther('0.1');
    const { length, keyHash, ciphertext, proof } = await proveOffer(file, { seller, buyer, key, nonce, digest });
    const terms = { buyer, nonce, length, digest, keyHash, price, deliveryBlocks: 3 };
    await (await sale.connect(alice).createOffer(terms, ciphertext, proof)).wait();
    const fund = await (await sale.connect(bob).fund(id, { value: price })).wait();
    const deadline = fund.blockNumber + 3;
    await rpc('evm_mine');
    const beforeClaim = await rpc('evm_snapshot');
    const paid = await (await sale.connect(alice).claim(id, key, { gasLimit: 150000 })).wait();
    assert.equal(paid.blockNumber, deadline - 1);
    const delivered = await sale.getOffer(id);
    assert.equal(delivered.state, 3n);
    assert.deepEqual(await recoverFile({
      seller, terms: delivered.terms.toObject(), ciphertext: delivered.ciphertext, key: delivered.key, state: 'Paid',
    }, digest), file);
    assert.ok(await rpc('evm_revert', beforeClaim));
    await rpc('evm_mine');
    await assert.rejects(sale.refund.staticCall(id), e => e.revert?.name === 'RefundTooEarly');
    const beforeRefund = await rpc('evm_snapshot');
    const before = await web.getBalance(buyer);
    const refunded = await (await sale.refund(id, { gasLimit: 80000 })).wait();
    assert.equal(refunded.blockNumber, deadline);
    assert.equal((await sale.getOffer(id)).state, 4n);
    assert.equal(await web.getBalance(buyer), before + price);
    assert.equal(await web.getBalance(sale.target), 0n);
    assert.ok(await rpc('evm_revert', beforeRefund));
    for (const at of [deadline, deadline + 1]) {
      await rpc('evm_mine');
      assert.equal(await web.getBlockNumber(), at);
      await assert.rejects(sale.connect(alice).claim.staticCall(id, key), e => e.revert?.name === 'ClaimExpired');
      await sale.refund.staticCall(id);
    }

    // Leave the same escrow address and template with swapped immutable references.
    assert.ok(await rpc('evm_revert', beforeDeploy));
    const wrong = await deploy(escrow.abi, escrow.evm.bytecode.object, hasher.target, verifierContract.target);
    assert.equal(wrong.target, sale.target);
    assert.equal(await wrong.verifier(), hasher.target);
  } finally {
    web.destroy();
    await provider.disconnect();
  }
  await assert.rejects(startChain({ dataDir }), /Bytecode không khớp/);
});
