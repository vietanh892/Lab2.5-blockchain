import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ContractFactory, Interface, Transaction, Wallet, getAddress, getCreateAddress, parseEther, toQuantity } from 'ethers';
import { poseidonContract } from 'circomlibjs';

const CHAIN_ID = 31337;
const GAS_PRICE = 2_000_000_000n;
// Bound each lab call separately. The gateway simulates the exact signed gas limit.
const GAS_LIMITS = { createOffer: 2_000_000n, fund: 90_000n, claim: 150_000n, refund: 80_000n };
const states = ['Missing', 'Open', 'Funded', 'Paid', 'Refunded'];

export class RequestError extends Error {}

export async function loadArtifacts() {
  try {
    const artifacts = JSON.parse(await readFile('build/contracts.json', 'utf8'));
    if (!artifacts.zkey) throw new Error('Artifact cũ. Chạy npm run setup và chọn thư mục dữ liệu mới.');
    return artifacts;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Chạy npm run setup để tạo hợp đồng và khóa chứng minh.');
    throw error;
  }
}

async function operatorWallet(dataDir) {
  if (!dataDir) return Wallet.createRandom();
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, 'operator.json');
  if (existsSync(path) !== existsSync(join(dataDir, 'chain'))) {
    throw new Error('Thiếu ví operator hoặc DB chain. Khôi phục đồng bộ thư mục dữ liệu hoặc chọn --data mới.');
  }
  try {
    const { privateKey } = JSON.parse(await readFile(path, 'utf8'));
    return new Wallet(privateKey);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const wallet = Wallet.createRandom();
    await writeFile(path, JSON.stringify({ privateKey: wallet.privateKey }), { flag: 'wx', mode: 0o600 });
    return wallet;
  }
}

export async function startChain({ dataDir, fund = [] } = {}) {
  const { escrow, verifier } = await loadArtifacts();
  const operator = await operatorWallet(dataDir);
  const { default: ganache } = await import('ganache');
  const provider = ganache.provider({
    chain: { chainId: CHAIN_ID, hardfork: 'shanghai', asyncRequestProcessing: false },
    database: dataDir ? { dbPath: join(dataDir, 'chain') } : {},
    logging: { quiet: true },
    miner: { instamine: 'eager', blockTime: 0, defaultGasPrice: GAS_PRICE },
    wallet: { accounts: [{ secretKey: operator.privateKey, balance: parseEther('1000') }] },
  });
  const rpc = (method, ...params) => provider.request({ method, params });
  const account = async address => ({
    balance: BigInt(await rpc('eth_getBalance', address, 'latest')).toString(),
    nonce: Number(await rpc('eth_getTransactionCount', address, 'latest')),
  });
  const block = async () => Number(await rpc('eth_blockNumber'));
  const iface = new Interface(escrow.abi);
  let tail = Promise.resolve();
  function serialize(action) {
    const result = tail.then(action);
    tail = result.catch(() => {});
    return result;
  }

  async function mineSigned(raw) {
    const hash = await rpc('eth_sendRawTransaction', raw);
    const receipt = await rpc('eth_getTransactionReceipt', hash);
    if (!receipt || receipt.transactionHash !== hash || BigInt(receipt.status) !== 1n) {
      throw new Error('Không xác nhận được giao dịch. Kiểm tra trạng thái trước khi thử lại.');
    }
    return { hash, blockNumber: Number(receipt.blockNumber), gasUsed: BigInt(receipt.gasUsed).toString() };
  }

  async function sendOperator(fields) {
    const { nonce } = await account(operator.address);
    const raw = await operator.signTransaction({
      type: 0, chainId: CHAIN_ID, nonce, gasLimit: 5_000_000n, gasPrice: GAS_PRICE, ...fields,
    });
    return mineSigned(raw);
  }

  async function deploy(nonce, abi, bytecode, args = []) {
    const address = getCreateAddress({ from: operator.address, nonce });
    const { data } = await new ContractFactory(abi, bytecode).getDeployTransaction(...args);
    if (await rpc('eth_getCode', address, 'latest') === '0x') {
      if ((await account(operator.address)).nonce !== nonce || await block() !== nonce) {
        throw new Error('Cơ sở dữ liệu triển khai không nhất quán. Kiểm tra ví operator và DB chain.');
      }
      await sendOperator({ data });
    }
    // Simulating creation resolves Solidity immutables with the expected constructor arguments.
    const expected = await rpc('eth_call', { from: operator.address, data }, 'latest');
    if (expected === '0x' || await rpc('eth_getCode', address, 'latest') !== expected) {
      throw new Error(`Bytecode không khớp tại ${address}. Dùng đúng bộ build hoặc chọn --data mới.`);
    }
    return address;
  }

  try {
    const hasher = await deploy(0, poseidonContract.generateABI(1), poseidonContract.createCode(1));
    const verifierAddress = await deploy(1, verifier.abi, `0x${verifier.evm.bytecode.object}`);
    const address = await deploy(2, escrow.abi, `0x${escrow.evm.bytecode.object}`, [verifierAddress, hasher]);
    for (const recipient of new Set(fund.map(getAddress))) {
      if ((await account(recipient)).balance === '0') {
        await sendOperator({ to: recipient, value: parseEther('10'), gasLimit: 21_000n });
      }
    }
    async function getOffer(id) {
      const data = iface.encodeFunctionData('getOffer', [id]);
      const result = await rpc('eth_call', { to: address, data }, 'latest');
      const [offer] = iface.decodeFunctionResult('getOffer', result);
      if (!offer.state) return null;
      const terms = offer.terms.toObject();
      return {
        id: id.toLowerCase(), seller: offer.seller, terms, state: states[Number(offer.state)],
        deadlineBlock: Number(offer.deadlineBlock), key: offer.key || null, ciphertext: [...offer.ciphertext],
      };
    }

    const submit = raw => serialize(async () => {
      let tx, call;
      try {
        tx = Transaction.from(raw);
        call = iface.parseTransaction({ data: tx.data });
      } catch {
        throw new RequestError('Giao dịch đã ký không hợp lệ.');
      }
      if (!tx.from || tx.to !== address || tx.chainId !== BigInt(CHAIN_ID) || tx.type !== 0 ||
          tx.gasPrice !== GAS_PRICE || !Object.hasOwn(GAS_LIMITS, call?.name) || tx.gasLimit !== GAS_LIMITS[call.name]) {
        throw new RequestError('Giao dịch không thuộc mạng hoặc hợp đồng của lab.');
      }
      const { balance, nonce } = await account(tx.from);
      if (tx.nonce !== nonce) throw new RequestError('Sai nonce. Kiểm tra trạng thái rồi ký lại.');
      if (BigInt(balance) < tx.value + tx.gasLimit * GAS_PRICE) {
        throw new RequestError('Ví thiếu số dư cho giá và phí gas. Để operator trả phí hoàn tiền, dùng refund --id <id>.');
      }

      // A rejected or reverted claim would expose its key via transaction calldata.
      const height = await block();
      if (call.name === 'claim') {
        const offer = await getOffer(call.args.id);
        if (offer?.state === 'Funded' && height + 1 >= offer.deadlineBlock) {
          throw new RequestError('ClaimExpired');
        }
      }
      try {
        await rpc('eth_call', {
          from: tx.from, to: tx.to, gas: toQuantity(tx.gasLimit), gasPrice: toQuantity(tx.gasPrice),
          value: toQuantity(tx.value), data: tx.data,
        }, toQuantity(height));
      } catch (error) {
        const data = typeof error.data === 'string' ? error.data : error.data?.result;
        const reason = typeof data === 'string' && data.length >= 10 ? iface.getError(data.slice(0, 10)) : null;
        throw new RequestError(reason?.name ?? 'Hợp đồng từ chối giao dịch.');
      }
      return mineSigned(raw);
    });

    // Validate and mine on the same queue as user transactions and timer blocks.
    const relayRefund = id => serialize(async () => {
      const offer = await getOffer(id);
      if (offer?.state !== 'Funded') throw new RequestError('InvalidState');
      if (await block() < offer.deadlineBlock) throw new RequestError('RefundTooEarly');
      const data = iface.encodeFunctionData('refund', [id]);
      const estimate = BigInt(await rpc('eth_estimateGas', { from: operator.address, to: address, data }));
      const gasLimit = estimate * 12n / 10n;
      if (gasLimit > GAS_LIMITS.refund || BigInt((await account(operator.address)).balance) < gasLimit * GAS_PRICE) {
        throw new RequestError('Operator không đủ phí hoàn tiền. Dùng refund --id <id> --wallet <ví trả phí>.');
      }
      return sendOperator({ to: address, data, gasLimit });
    });

    return {
      info: { address, relayer: operator.address, chainId: CHAIN_ID, gasPrice: GAS_PRICE, gasLimits: GAS_LIMITS },
      account, block, getOffer, submit, relayRefund,
      mineBlock: () => serialize(() => rpc('evm_mine')),
      close: async () => {
        await tail;
        await provider.disconnect();
      },
    };
  } catch (error) {
    await provider.disconnect();
    throw error;
  }
}
