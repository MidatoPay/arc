// Deploys MidatoInvoiceRegistry to Arc Mainnet from the operator Privy server wallet (plan 8.5, T24):
//   npm run contracts:build
//   npm run factoring:registry-deploy                  dry run: checks, estimates and has Privy sign; sends nothing
//   npm run factoring:registry-deploy -- --broadcast   IRREVERSIBLE, pays real gas: only with explicit authorization
// constructor(admin, operator): FACTORING_REGISTRY_ADMIN gets DEFAULT_ADMIN_ROLE and FACTORING_REGISTRY_OPERATOR
// gets REGISTRAR_ROLE and CESSION_ROLE. The deployer (the operator) gets nothing from the deploy itself.
// Same rules as every server transaction (ARC-RULES.md): chain checked, gas estimated, EIP-1559 at or above the
// 20 gwei floor, the signed transaction saved under contracts/broadcast/ before it is sent, and a rerun only
// follows or rebroadcasts those same bytes. Prints public data only, never the signed bytes or credentials.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Interface, Transaction, ZeroHash, concat, formatUnits, getAddress, getCreateAddress, id } from 'ethers';
import { NETWORK } from '../src/network.js';
import { feeFields, gasLimitWithMargin, sameAddress } from '../src/arc.js';
import { ArcRpcRejected, alreadySubmitted, assertArcNetwork, createArcRpc } from '../netlify/functions/lib/arcRpc.js';
import { registrySigner, registryWallet } from '../netlify/functions/lib/factoringRegistry.js';

const ARTIFACT = new URL('../contracts/out/MidatoInvoiceRegistry.sol/MidatoInvoiceRegistry.json', import.meta.url);
const ABI = new URL('../contracts/abi/MidatoInvoiceRegistry.abi.json', import.meta.url);
const ROLES = new Interface(['function hasRole(bytes32 role,address account) view returns (bool)']);
export const ROLE = Object.freeze({ admin: ZeroHash, registrar: id('REGISTRAR_ROLE'), cession: id('CESSION_ROLE') });
const fail = code => Object.assign(new Error(code), { code });

async function readJson(url, missing) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { throw fail(missing); }
}

/**
 * Dry run (default) or deploy. Options exist for tests: rpc, signer, env, broadcast, saved
 * (URL of the saved deploy), artifact (URL), network, wait.
 */
export async function deployRegistry({ env = process.env, broadcast = false, network = NETWORK,
  rpc = createArcRpc({ unavailable: 'deploy_rpc_unavailable', timeout: 'deploy_rpc_timeout', rejected: 'deploy_rpc_rejected' }),
  signer, artifact = ARTIFACT, saved: savedUrl = new URL(`../contracts/broadcast/privy-deploy-${network.chainId}.json`, import.meta.url),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const hasRole = async (registry, role, account) => ROLES.decodeFunctionResult('hasRole',
    await rpc('eth_call', [{ to: registry, data: ROLES.encodeFunctionData('hasRole', [role, account]) }, 'latest']))[0];

  // Receipt, deployed code and the exact role split the constructor must leave.
  const verify = async (deploy, receipt) => {
    if (receipt.status !== '0x1') throw fail('deploy_reverted');
    if (!sameAddress(receipt.contractAddress, deploy.contractAddress)) throw fail('deploy_address_mismatch');
    if ((await rpc('eth_getCode', [deploy.contractAddress, 'latest'])).length <= 2) throw fail('deploy_without_code');
    const at = deploy.contractAddress;
    const roles = await Promise.all([hasRole(at, ROLE.admin, deploy.admin), hasRole(at, ROLE.registrar, deploy.operator),
      hasRole(at, ROLE.cession, deploy.operator), hasRole(at, ROLE.admin, deploy.operator),
      hasRole(at, ROLE.registrar, deploy.admin), hasRole(at, ROLE.cession, deploy.admin)]);
    if (roles.join() !== 'true,true,true,false,false,false') throw fail('deploy_roles_mismatch');
  };

  // Follows a saved deploy: receipt, consumed nonce, or a rebroadcast of the identical bytes.
  const follow = async deploy => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const receipt = await rpc('eth_getTransactionReceipt', [deploy.txHash]);
      if (receipt) {
        await verify(deploy, receipt);
        return { ok: true, deployed: true, txHash: deploy.txHash, block: String(BigInt(receipt.blockNumber)),
          contractAddress: deploy.contractAddress, env: `FACTORING_REGISTRY_ADDRESS=${deploy.contractAddress}` };
      }
      // Another transaction used this nonce: the saved deploy can never land. Review by hand; never re-sign blindly.
      if (BigInt(await rpc('eth_getTransactionCount', [deploy.operator, 'latest'])) > BigInt(deploy.nonce)) throw fail('deploy_nonce_consumed');
      if (!broadcast) return { ok: true, deployed: false, pending: true, txHash: deploy.txHash, contractAddress: deploy.contractAddress };
      try { await rpc('eth_sendRawTransaction', [deploy.signedTx]); }
      catch (error) { if (!alreadySubmitted(error)) throw error; }
      await wait(1500);
    }
    return { ok: false, error: 'deploy_receipt_pending', txHash: deploy.txHash, hint: 'run the same command again' };
  };

  if (network.chainId !== 5042) throw fail('arc_mainnet_only');
  const { walletId, address: operator } = registryWallet(env);
  const adminText = env.FACTORING_REGISTRY_ADMIN?.trim() || '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(adminText)) throw fail('invalid_factoring_registry_admin');
  const admin = getAddress(adminText);
  if (sameAddress(admin, operator)) throw fail('admin_equals_operator');
  await assertArcNetwork(rpc, network);

  let saved = null;
  try { saved = JSON.parse(await readFile(savedUrl, 'utf8')); }
  catch (error) { if (error?.code !== 'ENOENT') throw fail('saved_deploy_unreadable'); }
  if (saved) {
    if (!sameAddress(saved.operator, operator) || !sameAddress(saved.admin, admin)) throw fail('saved_deploy_other_roles');
    return follow(saved);
  }
  if (env.FACTORING_REGISTRY_ADDRESS?.trim()) throw fail('registry_address_already_set');

  // The bytecode must come from the same build as the ABI the server encodes with.
  const built = await readJson(artifact, 'registry_artifact_missing');
  const abi = await readJson(ABI, 'registry_abi_missing');
  if (JSON.stringify(built.abi) !== JSON.stringify(abi)) throw fail('registry_artifact_stale');
  const bytecode = built.bytecode?.object || '';
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode)) throw fail('registry_artifact_missing');
  const data = concat([bytecode, new Interface(abi).encodeDeploy([admin, operator])]);

  let estimate;
  try { estimate = await rpc('eth_estimateGas', [{ from: operator, data }]); }
  catch (error) { throw error instanceof ArcRpcRejected ? fail('deploy_estimate_failed') : error; }
  const [gasPrice, pending, latest, balance] = await Promise.all([rpc('eth_gasPrice', []),
    rpc('eth_getTransactionCount', [operator, 'pending']), rpc('eth_getTransactionCount', [operator, 'latest']),
    rpc('eth_getBalance', [operator, 'latest'])]);
  if (BigInt(pending) !== BigInt(latest)) throw fail('operator_has_pending_transactions');
  const nonce = Number(BigInt(latest));
  const tx = Transaction.from({ type: 2, chainId: network.chainId, to: null, data, value: 0n, nonce,
    gasLimit: gasLimitWithMargin(estimate), ...feeFields({ gasPrice, network }) });
  const maxCost = tx.gasLimit * tx.maxFeePerGas;
  if (BigInt(balance) < maxCost) throw fail('operator_gas_low');

  // Privy signs; the signer checks the wallet ID belongs to the operator and the bytes match tx exactly.
  let signedTx;
  try { signedTx = await (signer || registrySigner(env)).signTransaction(tx); }
  catch (error) { throw error?.code ? error : fail('deploy_sign_failed'); }
  const plan = { network: network.network, chainId: network.chainId, walletId, operator, admin, nonce: String(nonce),
    contractAddress: getCreateAddress({ from: operator, nonce }), txHash: Transaction.from(signedTx).hash,
    gasLimit: String(tx.gasLimit), maxFeePerGas: String(tx.maxFeePerGas), maxCostUsdc: formatUnits(maxCost, 18),
    balanceUsdc: formatUnits(BigInt(balance), 18) };
  if (!broadcast) return { ok: true, dryRun: true, ...plan, hint: 'nothing was sent; add -- --broadcast only with authorization' };
  // Durable before broadcast: a rerun finds this file and never signs a second deploy.
  await mkdir(new URL('.', savedUrl), { recursive: true });
  await writeFile(savedUrl, JSON.stringify({ ...plan, signedTx }, null, 2), { flag: 'wx' });
  return follow({ ...plan, signedTx });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await deployRegistry({ broadcast: process.argv.slice(2).includes('--broadcast') });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: /^[a-z0-9_]{2,64}$/.test(error?.code || '') ? error.code : 'factoring_registry_deploy_failed' }));
    process.exitCode = 1;
  }
}
