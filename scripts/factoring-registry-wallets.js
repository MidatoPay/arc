// Creates, once, the Privy server wallets that hold the invoice registry roles:
//   npm run factoring:registry-wallets
// operator: REGISTRAR_ROLE and CESSION_ROLE. Signs every registry write and the deploy.
// admin: DEFAULT_ADMIN_ROLE. Only grants and revokes roles; must differ from the operator.
// A wallet whose ID is already in the env is looked up and never recreated. A new one is
// created with a fixed idempotency key, but Privy keeps those keys only for a while: paste
// the printed lines into .env and Netlify right away so a later run finds them.
// Prints wallet IDs and addresses only (public). The Privy app secret never leaves the client.
import { getAddress } from 'ethers';
import { getPaymentPrivy } from '../netlify/functions/lib/paymentRuntime.js';
import { sameAddress } from '../src/arc.js';

const ROLES = [
  { role: 'operator', idKey: 'FACTORING_REGISTRY_WALLET_ID', addressKey: 'FACTORING_REGISTRY_OPERATOR' },
  { role: 'admin', idKey: 'FACTORING_REGISTRY_ADMIN_WALLET_ID', addressKey: 'FACTORING_REGISTRY_ADMIN' },
];
const fail = code => Object.assign(new Error(code), { code });

async function walletFor(privy, { role, idKey, addressKey }, env) {
  const id = env[idKey]?.trim();
  const expected = env[addressKey]?.trim();
  let wallet, created = false;
  if (id) {
    try { wallet = await privy.walletApi.getWallet({ id }); } catch { throw fail(`${role}_wallet_not_found`); }
  } else {
    if (expected) throw fail(`${role}_address_without_wallet_id`);
    try {
      wallet = await privy.walletApi.createWallet({ chainType: 'ethereum', idempotencyKey: `midatopay-factoring-registry-${role}-v1` });
    } catch { throw fail(`${role}_wallet_create_failed`); }
    created = true;
  }
  if (wallet?.chainType !== 'ethereum' || !/^0x[0-9a-fA-F]{40}$/.test(wallet?.address || '')) throw fail(`${role}_wallet_not_ethereum`);
  if (expected && !sameAddress(expected, wallet.address)) throw fail(`${role}_wallet_address_mismatch`);
  return { role, idKey, addressKey, id: wallet.id, address: getAddress(wallet.address), created };
}

try {
  const privy = getPaymentPrivy();
  const wallets = [];
  for (const role of ROLES) wallets.push(await walletFor(privy, role, process.env));
  if (sameAddress(wallets[0].address, wallets[1].address)) throw fail('admin_equals_operator');
  console.log(JSON.stringify({ ok: true, wallets: wallets.map(({ role, id, address, created }) => ({ role, id, address, created })) }));
  // Lines to paste into .env and the Netlify environment.
  for (const wallet of wallets) console.log(`${wallet.idKey}=${wallet.id}\n${wallet.addressKey}=${wallet.address}`);
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.code || 'factoring_registry_wallets_failed' }));
  process.exitCode = 1;
}
