import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Wallet, parseEther } from 'ethers';
import { loadArtifacts, startChain } from '../src/chain.mjs';
import { checkTerms, createClient, deliveryMessage, sendCall } from '../src/client.mjs';
import { approval, downloadApproved, saveApproval } from '../src/receipt.mjs';
import { FIELD, MAX_BYTES, digestFile, offerId, proveOffer, randomKey, randomNonce, recoverFile } from '../src/crypto.mjs';
import { startGateway } from '../src/gateway.mjs';

test('Mua bán tệp qua cổng giao dịch và hợp đồng EVM', async t => {
  const alice = Wallet.createRandom();
  const bob = Wallet.createRandom();
  const eve = Wallet.createRandom();
  const { escrow: { abi } } = await loadArtifacts();
  const dataDir = await mkdtemp(join(tmpdir(), 'file-escrow-test-'));
  let chain, gateway;
  t.after(async () => {
    await gateway?.close();
    await chain?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  chain = await startChain({ dataDir, fund: [alice.address, bob.address, eve.address] });
  let now = Date.now();
  gateway = await startGateway(chain, 0, () => now);
  let client = createClient(gateway.url);

  const price = parseEther('0.1');
  const deliveryBlocks = 8;
  const gasPrice = BigInt((await client.network()).gasPrice);
  const contract = (await client.network()).address;
  const balance = async address => BigInt((await client.account(address)).balance);
  const tx = (wallet, method, args, options) => sendCall(client, abi, wallet, method, args, options);
  const post = (path, data) => fetch(gateway.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const deployment = await client.network();
  const receiptPath = join(dataDir, 'approval.json');

  async function prepare(file, key = randomKey()) {
    const digest = await digestFile(file);
    const nonce = randomNonce();
    const params = { seller: alice.address, buyer: bob.address, nonce, digest };
    const { length, keyHash, ciphertext, proof } = await proveOffer(file, { ...params, key });
    const terms = { buyer: bob.address, nonce, length, digest, keyHash, price, deliveryBlocks };
    return { key, terms, ciphertext, proof, id: offerId(alice.address, bob.address, nonce) };
  }

  const file = Buffer.from(Array.from({ length: MAX_BYTES }, (_, i) => i % 256));
  const sale = await prepare(file);
  const { terms, ciphertext, proof, id, key } = sale;

  await t.test('Wrong File Attack, proof hỏng và public inputs không khớp', async () => {
    await assert.rejects(proveOffer(Buffer.from('wrong file'), {
      seller: alice.address, buyer: bob.address, nonce: terms.nonce, digest: terms.digest, key,
    }), /không khớp digest/);
    await assert.rejects(digestFile(Buffer.alloc(MAX_BYTES + 1)), /vượt quá/);
    const height = (await client.block()).number;
    // Valid proof and key for the seller's bytes, but the buyer requires a different file.
    const expected = await digestFile(Buffer.from('expected'));
    await assert.rejects(tx(alice, 'createOffer', [{ ...terms, digest: expected }, ciphertext, proof]), /InvalidProof/);
    await assert.rejects(tx(alice, 'createOffer', [terms, ciphertext, { ...proof, a: [0, 0] }]), /InvalidProof/);
    for (const change of [{ keyHash: (terms.keyHash + 1n) % FIELD }, { length: 991 }, { nonce: terms.nonce ^ 1n }]) {
      await assert.rejects(tx(alice, 'createOffer', [{ ...terms, ...change }, ciphertext, proof]), /InvalidProof/);
    }
    for (const change of [{ deliveryBlocks: 2 }, { deliveryBlocks: 100001 }, { price: 0n }]) {
      await assert.rejects(tx(alice, 'createOffer', [{ ...terms, ...change }, ciphertext, proof]), /InvalidTerms/);
    }
    const badCiphertext = [...ciphertext];
    badCiphertext[0] = (badCiphertext[0] + 1n) % FIELD;
    await assert.rejects(tx(alice, 'createOffer', [terms, badCiphertext, proof]), /InvalidProof/);
    await assert.rejects(tx(alice, 'createOffer', [{ ...terms, digest: (terms.digest + 1n) % FIELD }, ciphertext, proof]), /InvalidProof/);
    await assert.rejects(tx(eve, 'createOffer', [terms, ciphertext, proof]), /InvalidProof/);
    await assert.rejects(tx(alice, 'createOffer', [{ ...terms, buyer: eve.address }, ciphertext, proof]), /InvalidProof/);
    await assert.rejects(client.offer(id), /Không tìm thấy/);
    assert.equal((await client.block()).number, height);
    assert.equal(await balance(contract), 0n);
  });

  await t.test('Khóa chưa công khai, ký quỹ sai vai trò hoặc sai giá bị từ chối', async () => {
    await tx(alice, 'createOffer', [terms, ciphertext, proof]);
    const open = await client.offer(id);
    assert.equal(open.state, 'Open');
    assert.equal(open.key, null);
    await assert.rejects(client.delivery(id, bob), /sau khi giao dịch đã thanh toán/);
    assert.throws(() => checkTerms(open, { ...terms, seller: alice.address, price: price + 1n }), /không khớp/);
    assert.throws(() => checkTerms(open, { ...terms, seller: alice.address, digest: (terms.digest + 1n) % FIELD }), /không khớp/);
    checkTerms(open, { ...terms, seller: alice.address });
    const approved = approval(deployment, id, bob.address, open);
    await saveApproval(receiptPath, approved);
    await assert.rejects(saveApproval(receiptPath, { ...approved, price: '1' }), /không khớp/);
    await assert.rejects(tx(alice, 'createOffer', [{ ...terms, price: 1n }, ciphertext, proof]), /DuplicateOffer/);
    await assert.rejects(tx(bob, 'fund', [id], { value: price, overrides: { chainId: 1 } }), /không thuộc/);
    await assert.rejects(tx(bob, 'fund', [id], { value: price, overrides: { to: eve.address } }), /không thuộc/);

    await assert.rejects(tx(alice, 'claim', [id, key]), /InvalidState/);
    await assert.rejects(tx(eve, 'fund', [id], { value: price }), /Unauthorized/);
    await assert.rejects(tx(bob, 'fund', [id], { value: price - 1n }), /WrongAmount/);
    assert.equal((await client.offer(id)).state, 'Open');
    await saveApproval(receiptPath, approved);
    const before = await balance(bob.address);
    const funded = await tx(bob, 'fund', [id], { value: price });
    const offer = await client.offer(id);
    assert.equal(offer.state, 'Funded');
    assert.equal(offer.key, null);
    assert.equal(offer.deadlineBlock, funded.blockNumber + deliveryBlocks);
    assert.equal(await balance(contract), price);
    assert.equal(await balance(bob.address), before - price - gasPrice * BigInt(funded.gasUsed));
    await assert.rejects(client.delivery(id, bob), /sau khi giao dịch đã thanh toán/);
    await assert.rejects(tx(bob, 'fund', [id], { value: price }), /InvalidState/);
    await assert.rejects(tx(bob, 'refund', [id]), /RefundTooEarly/);
    const rpc = await fetch(gateway.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_getBlockByNumber', params: ['pending', true], id: 1 }),
    });
    assert.equal(rpc.status, 404);
  });

  await t.test('Thanh toán đúng một lần và khôi phục đủ 992 byte nhị phân', async () => {
    const height = (await client.block()).number;
    await assert.rejects(tx(alice, 'claim', [id, key === 1n ? 2n : 1n]), /InvalidKey/);
    for (const invalid of [0n, FIELD]) await assert.rejects(tx(alice, 'claim', [id, invalid]), /InvalidKey/);
    await assert.rejects(tx(bob, 'claim', [id, key]), /Unauthorized/);
    assert.equal((await client.block()).number, height);
    assert.equal((await client.offer(id)).key, null);

    const before = await balance(alice.address);
    const paid = await tx(alice, 'claim', [id, key]);
    const offer = await client.offer(id);
    assert.equal(offer.state, 'Paid');
    assert.equal(offer.key, null);
    assert.equal(await balance(alice.address), before + price - gasPrice * BigInt(paid.gasUsed));
    assert.equal(await balance(contract), 0n);
    await assert.rejects(client.delivery(id, eve), /Chỉ người mua/);
    const delivery = await client.delivery(id, bob);
    assert.equal(delivery.key, key.toString());
    assert.deepEqual(await recoverFile(delivery), file);
    await assert.rejects(recoverFile(delivery, (terms.digest + 1n) % FIELD), /không khớp/);
    delivery.ciphertext[0] = String((BigInt(delivery.ciphertext[0]) + 1n) % FIELD);
    await assert.rejects(recoverFile(delivery), /không khớp|không hợp lệ/);
    await assert.rejects(client.refund(id), /InvalidState/);
    await assert.rejects(tx(alice, 'claim', [id, key]), /InvalidState/);
    await assert.rejects(tx(bob, 'refund', [id]), /InvalidState/);
    await assert.rejects(tx(alice, 'createOffer', [terms, ciphertext, proof]), /DuplicateOffer/);
  });

  await t.test('Biên nhận ghim mạng, hợp đồng, ID, hai ví, giá, thời hạn và nội dung', async () => {
    const approved = JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.deepEqual(await downloadApproved(client, id, bob, approved), file);
    for (const change of [
      { chainId: 1 }, { contract: eve.address }, { id: offerId(alice.address, bob.address, 0n) },
      { buyer: eve.address }, { seller: eve.address }, { price: '1' }, { deliveryBlocks: '9' },
      { digest: '0' }, { keyHash: '0' }, { length: '1' }, { ciphertextHash: '0x00' },
    ]) {
      await assert.rejects(downloadApproved(client, id, bob, { ...approved, ...change }), /[Bb]iên nhận/);
    }
  });

  await t.test('Challenge chỉ dùng một lần, kể cả khi gửi đồng thời và sau khi mở lại HTTP', async () => {
    async function signed() {
      const challenge = await (await post('/challenge', { id })).json();
      const signature = await bob.signMessage(deliveryMessage(deployment, id, bob.address, challenge));
      return { id, nonce: challenge.nonce, signature };
    }
    const request = await signed();
    const other = offerId(alice.address, bob.address, terms.nonce ^ 1n);
    assert.equal((await post('/delivery', { ...request, id: other })).status, 400);
    const pair = await Promise.all([post('/delivery', request), post('/delivery', request)]);
    assert.deepEqual(pair.map(r => r.status).sort(), [200, 400]);
    assert.equal((await post('/delivery', request)).status, 400);
    const expired = await signed();
    now += 60_000;
    assert.equal((await post('/delivery', expired)).status, 400);
    const pending = await signed();
    await gateway.close();
    await assert.rejects(client.delivery(id, bob), /fetch failed/);
    gateway = await startGateway(chain, 0);
    client = createClient(gateway.url);
    assert.equal((await post('/delivery', pending)).status, 400);
    assert.deepEqual(await recoverFile(await client.delivery(id, bob)), file);
  });

  await t.test('Không tráo proof, biên nhận hoặc tệp chỉ khác byte 0 ở cuối', async () => {
    const bytes = Buffer.from([65, 0]);
    const other = await prepare(bytes, 1n);
    const expected = await digestFile(Buffer.from([65]));
    assert.notEqual(expected, other.terms.digest);
    const create = (terms, proof) => tx(alice, 'createOffer', [terms, other.ciphertext, proof]);
    await assert.rejects(create(other.terms, sale.proof), /InvalidProof/);
    await assert.rejects(create({ ...other.terms, digest: expected }, other.proof), /InvalidProof/);
    await create(other.terms, other.proof);
    const open = await client.offer(other.id);
    assert.throws(() => checkTerms(open, { ...other.terms, seller: alice.address, digest: expected }), /không khớp/);
    const approved = approval(deployment, other.id, bob.address, open);
    await tx(bob, 'fund', [other.id], { value: price });
    await tx(alice, 'claim', [other.id, other.key]);
    await assert.rejects(downloadApproved(client, id, bob, approved), /Biên nhận/);
    assert.deepEqual(await downloadApproved(client, other.id, bob, approved), bytes);
    assert.equal(await balance(contract), 0n);
  });

  await t.test('Hết hạn ở block kế tiếp, loại claim và hoàn ETH sau khi khởi động lại', async () => {
    const late = await prepare(Buffer.from([0, 12, 255, 0]));
    await tx(alice, 'createOffer', [late.terms, late.ciphertext, late.proof]);
    await tx(bob, 'fund', [late.id], { value: price });
    const { deadlineBlock } = await client.offer(late.id);
    await gateway.close();
    gateway = null;
    await chain.close();
    chain = null;
    chain = await startChain({ dataDir });
    gateway = await startGateway(chain, 0);
    client = createClient(gateway.url);
    assert.equal((await client.network()).address, contract);
    assert.equal((await client.offer(id)).state, 'Paid');
    assert.deepEqual(await downloadApproved(client, id, bob, JSON.parse(await readFile(receiptPath, 'utf8'))), file);
    assert.equal((await client.offer(late.id)).state, 'Funded');
    assert.equal(await balance(contract), price);

    while ((await client.block()).number < deadlineBlock - 1) await chain.mineBlock();
    await assert.rejects(tx(alice, 'claim', [late.id, late.key]), /ClaimExpired/);
    assert.equal((await client.block()).number, deadlineBlock - 1);
    assert.equal((await client.offer(late.id)).key, null);
    await chain.mineBlock();
    await assert.rejects(tx(alice, 'claim', [late.id, late.key]), /ClaimExpired/);
    // A third party may activate the refund, never collect the principal.
    const before = await balance(bob.address);
    const payer = await balance(eve.address);
    const refund = await tx(eve, 'refund', [late.id]);
    assert.equal(refund.blockNumber, deadlineBlock + 1);
    assert.equal(await balance(bob.address), before + price);
    assert.equal(await balance(eve.address), payer - gasPrice * BigInt(refund.gasUsed));
    const offer = await client.offer(late.id);
    assert.equal(offer.state, 'Refunded');
    assert.equal(offer.key, null);
    assert.equal(await balance(contract), 0n);
    await assert.rejects(client.delivery(late.id, bob), /sau khi giao dịch đã thanh toán/);
    await assert.rejects(tx(bob, 'refund', [late.id]), /InvalidState/);
    await assert.rejects(tx(alice, 'claim', [late.id, late.key]), /InvalidState/);
  });
});
