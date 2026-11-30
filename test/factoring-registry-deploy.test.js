// Registry deploy script (scripts/factoring-registry-deploy.js) against an in-memory Arc node
// and a fake Privy wallet API. Nothing reaches a network; files go to a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AbiCoder, Interface, Transaction, Wallet, getCreateAddress } from 'ethers';
import { deployRegistry, ROLE } from '../scripts/factoring-registry-deploy.js';
import { privyRegistrySigner } from '../netlify/functions/lib/factoringRegistry.js';
import { WALLET_ID, fakePrivy } from './factoring-privy.js';

const abi = JSON.parse(await readFile(new URL('../contracts/abi/MidatoInvoiceRegistry.abi.json', import.meta.url), 'utf8'));
const BYTECODE = '0x6080604052600080fd';
const ROLES = new Interface(['function hasRole(bytes32 role,address account) view returns (bool)']);
const hex = value => `0x${BigInt(value).toString(16)}`;

/** Arc node that mines a contract creation and grants the roles from its constructor arguments. */
function fakeChain({ balance = 10n ** 18n, chainId = 5042, swapRoles = false } = {}) {
  const state = { nonce: 0, pendingExtra: 0, mine: true, sent: [], receipts: new Map(), roles: new Set(), code: new Map() };
  const rpc = async (method, params = []) => {
    switch (method) {
      case 'eth_chainId': return hex(chainId);
      case 'eth_estimateGas': assert.equal(params[0].to, undefined); return hex(2_003_819);
      case 'eth_gasPrice': return hex(10_000_000_000n);
      case 'eth_getTransactionCount': return hex(state.nonce + (params[1] === 'pending' ? state.pendingExtra : 0));
      case 'eth_getBalance': return hex(balance);
      case 'eth_sendRawTransaction': {
        const tx = Transaction.from(params[0]);
        state.sent.push(params[0]);
        if (state.mine && !state.receipts.has(tx.hash)) {
          const at = getCreateAddress({ from: tx.from, nonce: tx.nonce }).toLowerCase();
          const [admin, operator] = AbiCoder.defaultAbiCoder().decode(['address', 'address'], '0x' + tx.data.slice(-128));
          const [a, o] = swapRoles ? [operator, admin] : [admin, operator];
          for (const grant of [`${ROLE.admin}:${a}`, `${ROLE.registrar}:${o}`, `${ROLE.cession}:${o}`]) state.roles.add(`${at}:${grant.toLowerCase()}`);
          state.code.set(at, '0x6080');
          state.receipts.set(tx.hash, { status: '0x1', contractAddress: at, blockNumber: '0x2a', logs: [] });
          state.nonce += 1;
        }
        return tx.hash;
      }
      case 'eth_getTransactionReceipt': return state.receipts.get(params[0]) || null;
      case 'eth_getCode': return state.code.get(params[0].toLowerCase()) || '0x';
      case 'eth_call': {
        const [role, account] = ROLES.decodeFunctionData('hasRole', params[0].data);
        const has = state.roles.has(`${params[0].to.toLowerCase()}:${role}:${account}`.toLowerCase());
        return ROLES.encodeFunctionResult('hasRole', [has]);
      }
      default: throw new Error(`unexpected ${method}`);
    }
  };
  return { rpc, state };
}

async function setup(t, { chain: chainOptions, artifactAbi = abi } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'midato-deploy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifact = pathToFileURL(join(dir, 'artifact.json'));
  await writeFile(artifact, JSON.stringify({ abi: artifactAbi, bytecode: { object: BYTECODE } }));
  const saved = pathToFileURL(join(dir, 'broadcast', 'privy-deploy-5042.json'));
  const operator = Wallet.createRandom(), admin = Wallet.createRandom();
  const privy = fakePrivy(operator);
  const signer = privyRegistrySigner({ walletId: WALLET_ID, address: operator.address, privy });
  const env = { FACTORING_REGISTRY_WALLET_ID: WALLET_ID, FACTORING_REGISTRY_OPERATOR: operator.address, FACTORING_REGISTRY_ADMIN: admin.address };
  const chain = fakeChain(chainOptions);
  const run = (extra = {}) => deployRegistry({ env, rpc: chain.rpc, signer, artifact, saved, wait: async () => {}, ...extra });
  const signs = () => privy.calls.filter(([name]) => name === 'signTransaction').map(([, input]) => input);
  return { run, chain, env, saved, operator, admin, signs };
}

test('the dry run estimates and has Privy sign a contract creation, and sends or saves nothing', async t => {
  const s = await setup(t);
  const plan = await s.run();
  assert.equal(plan.dryRun, true);
  assert.equal(plan.contractAddress, getCreateAddress({ from: s.operator.address, nonce: 0 }));
  assert.equal(plan.gasLimit, String(2_003_819n * 12n / 10n + 5_000n));
  assert.equal(plan.maxFeePerGas, '20000000000', 'the 20 gwei floor');
  assert.equal(s.chain.state.sent.length, 0);
  await assert.rejects(() => readFile(s.saved), /ENOENT/);
  const [input] = s.signs();
  assert.equal(input.walletId, WALLET_ID);
  assert.ok(!('to' in input.transaction), 'a contract creation has no to');
  assert.equal(input.transaction.chainId, 5042);
  assert.ok(input.transaction.data.startsWith(BYTECODE));
  assert.ok(!('signedTx' in plan), 'the signed bytes are not printed');
});

test('broadcast saves the signed deploy first, verifies the roles and a rerun never signs a second deploy', async t => {
  const s = await setup(t);
  const result = await s.run({ broadcast: true });
  assert.equal(result.deployed, true);
  assert.equal(result.contractAddress, getCreateAddress({ from: s.operator.address, nonce: 0 }));
  assert.equal(result.env, `FACTORING_REGISTRY_ADDRESS=${result.contractAddress}`);
  const saved = JSON.parse(await readFile(s.saved, 'utf8'));
  assert.deepEqual(s.chain.state.sent, [saved.signedTx]);
  assert.equal(Transaction.from(saved.signedTx).from, s.operator.address);
  assert.equal(Transaction.from(saved.signedTx).to, null);
  const again = await s.run({ broadcast: true });
  assert.equal(again.deployed, true);
  assert.equal(s.signs().length, 1, 'signed once');
  assert.equal(s.chain.state.sent.length, 1, 'nothing sent again once mined');
});

test('an unmined deploy is only rebroadcast with the identical bytes; a consumed nonce stops it', async t => {
  const s = await setup(t);
  s.chain.state.mine = false;
  const first = await s.run({ broadcast: true });
  assert.equal(first.error, 'deploy_receipt_pending');
  const saved = JSON.parse(await readFile(s.saved, 'utf8'));
  assert.ok(s.chain.state.sent.length > 1);
  assert.ok(s.chain.state.sent.every(raw => raw === saved.signedTx));
  const dry = await s.run();
  assert.equal(dry.pending, true, 'a dry run only reports the saved deploy');
  s.chain.state.mine = true;
  assert.equal((await s.run({ broadcast: true })).deployed, true);
  assert.equal(s.signs().length, 1);

  const other = await setup(t);
  other.chain.state.mine = false;
  await other.run({ broadcast: true });
  other.chain.state.nonce = 1;
  await assert.rejects(() => other.run({ broadcast: true }), /deploy_nonce_consumed/);
});

test('the deploy refuses unsafe inputs before signing', async t => {
  const s = await setup(t);
  const cases = [
    [{ env: { ...s.env, FACTORING_REGISTRY_ADMIN: s.env.FACTORING_REGISTRY_OPERATOR.toLowerCase() } }, /admin_equals_operator/],
    [{ env: { ...s.env, FACTORING_REGISTRY_ADMIN: '' } }, /invalid_factoring_registry_admin/],
    [{ env: { ...s.env, FACTORING_REGISTRY_WALLET_ID: '' } }, /invalid_factoring_registry_wallet_id/],
    [{ env: { ...s.env, FACTORING_REGISTRY_ADDRESS: '0x' + '1'.repeat(40) } }, /registry_address_already_set/],
    [{ rpc: fakeChain({ chainId: 1 }).rpc }, /arc_rpc_network_mismatch/],
    [{ rpc: fakeChain({ balance: 1n }).rpc }, /operator_gas_low/],
    [{ network: { chainId: 1 } }, /arc_mainnet_only/],
  ];
  for (const [options, expected] of cases) await assert.rejects(() => s.run(options), expected);
  s.chain.state.pendingExtra = 1;
  await assert.rejects(() => s.run(), /operator_has_pending_transactions/);
  assert.equal(s.signs().length, 0);

  const stale = await setup(t, { artifactAbi: abi.filter(entry => entry.name !== 'collect') });
  await assert.rejects(() => stale.run(), /registry_artifact_stale/);
  const swapped = await setup(t, { chain: { swapRoles: true } });
  await assert.rejects(() => swapped.run({ broadcast: true }), /deploy_roles_mismatch/);
});
