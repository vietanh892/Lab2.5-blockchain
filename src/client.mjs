import { Interface, getAddress } from 'ethers';

export function deliveryMessage({ chainId, address }, id, buyer, { nonce, expires }) {
  return ['Digital File Escrow / delivery v2', chainId, address, id.toLowerCase(), buyer, nonce, expires].join('\n');
}

export function createClient(url) {
  async function request(path, data) {
    let response, payload;
    try {
      response = await fetch(new URL(path, url), {
        ...(data && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status >= 500) throw new Error('Cổng giao dịch tạm thời không khả dụng.');
      payload = await response.json();
    } catch (error) {
      // A lost response can follow a successful on-chain transaction.
      if (path === '/transactions' || path === '/refund') {
        throw new Error('Chưa rõ kết quả giao dịch. Dùng status --id <id> trước khi thử lại.');
      }
      throw error;
    }
    if (!response.ok) throw new Error(payload.error ?? `HTTP ${response.status}`);
    return payload;
  }

  const network = async () => {
    const info = await request('/network');
    if (info.chainId !== 31337 || info.address !== getAddress(info.address)) throw new Error('Sai mạng hoặc địa chỉ escrow.');
    return info;
  };
  return {
    network,
    block: () => request('/block'),
    account: address => request(`/account/${getAddress(address)}`),
    offer: id => request(`/offer/${id}`),
    submit: raw => request('/transactions', { raw }),
    refund: id => request('/refund', { id }),
    delivery: async (id, wallet, deployment) => {
      const challenge = await request('/challenge', { id });
      const message = deliveryMessage(deployment ?? await network(), id, wallet.address, challenge);
      return request('/delivery', { id, nonce: challenge.nonce, signature: await wallet.signMessage(message) });
    },
  };
}

export async function sendCall(client, abi, wallet, method, args, { value = 0n, overrides = {}, network } = {}) {
  network ??= await client.network();
  const { nonce } = await client.account(wallet.address);
  const raw = await wallet.signTransaction({
    type: 0, chainId: network.chainId, nonce, to: network.address, value,
    gasLimit: network.gasLimits[method], gasPrice: network.gasPrice,
    data: new Interface(abi).encodeFunctionData(method, args),
    ...overrides,
  });
  return client.submit(raw);
}

export function checkTerms(offer, { seller, buyer, digest, price, deliveryBlocks }) {
  const { terms } = offer;
  if (offer.state !== 'Open') throw new Error('Chào bán không ở trạng thái Open.');
  if (offer.seller !== getAddress(seller) || terms.buyer !== getAddress(buyer) || BigInt(terms.digest) !== digest ||
      BigInt(terms.price) !== price || Number(terms.deliveryBlocks) !== deliveryBlocks) {
    throw new Error('Chào bán không khớp địa chỉ, digest, giá hoặc thời hạn đã thỏa thuận.');
  }
}
