import { Interface, Transaction, getAddress, toBeHex } from 'ethers';
import { NETWORK } from '../../../src/network.js';
import { feeFields, gasLimitWithMargin, sameAddress } from '../../../src/arc.js';
import { PaymentError } from './paymentCore.js';
import { getPaymentPrivy } from './paymentRuntime.js';
import { ArcRpcRejected, alreadySubmitted, assertArcNetwork, createArcRpc } from './arcRpc.js';
import { chainArgs } from './factoringHashes.js';
import { openReview } from './factoringOrders.js';
import { iso, nowMs } from './factoringDb.js';
// Writer of the on-chain invoice registry (plan T21). It drains the
// factoring_chain_events queue with the same rules as settlePayout
// (ARC-RULES.md): nonce under a database lock, gas estimated before signing,
// signed transaction committed before broadcasting, identical rebroadcasts only,
// and manual review for reverted receipts, consumed nonces or unexpected logs.
// Money never waits for the chain: the queue only follows the invoice.

export const REGISTRY = new Interface([
  'function register(uint256 tokenId,address issuer,bytes32 invoiceHash,bytes32 frameworkHash,uint64 nominalCents,uint32 issueDate,uint32 dueDate,bool fce,bool simulated)',
  'function setStatus(uint256 tokenId,uint8 to,uint8 detail,bytes32 evidenceHash)',
  'function recordTaken(uint256 tokenId,bytes32 termsHash,bytes32 assignmentHash,uint16 rateBps,uint16 feeBps,uint32 termDays,uint64 discountCents,uint64 advanceCents,uint64 feeCents)',
  'function cede(uint256 tokenId,address investor,bytes32 paymentEvidenceHash)',
  'function collect(uint256 tokenId,bytes32 paymentEvidenceHash)',
  'event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)',
  'event InvoiceRegistered(uint256 indexed tokenId,address indexed issuer,bytes32 invoiceHash,bytes32 frameworkHash,uint64 nominalCents,uint32 issueDate,uint32 dueDate,bool fce,bool simulated)',
  'event InvoiceStatusChanged(uint256 indexed tokenId,uint8 from,uint8 to,uint8 detail,bytes32 evidenceHash)',
  'event InvoiceTermsRecorded(uint256 indexed tokenId,bytes32 termsHash,bytes32 assignmentHash,uint16 rateBps,uint16 feeBps,uint32 termDays,uint64 discountCents,uint64 advanceCents,uint64 feeCents)',
  'event InvoiceCeded(uint256 indexed tokenId,address indexed from,address indexed to,bytes32 paymentEvidenceHash)',
  'event InvoiceCollected(uint256 indexed tokenId,address indexed holder,bytes32 paymentEvidenceHash)',
]);

/** Contract `Status` enum (contracts/src/MidatoInvoiceRegistry.sol). */
export const STATUS = Object.freeze({ None: 0, Sent: 1, Accepted: 2, Rejected: 3, Published: 4, OfferExpired: 5, Taken: 6,
  PaymentsConfirmed: 7, Ceded: 8, Collected: 9, Defaulted: 10 });
const SET_STATUS = Object.freeze({ accepted: STATUS.Accepted, rejected: STATUS.Rejected, published: STATUS.Published,
  offer_expired: STATUS.OfferExpired, defaulted: STATUS.Defaulted });
/** Origin statuses each setStatus kind can come from on chain. */
const SET_STATUS_FROM = Object.freeze({ accepted: [STATUS.Sent], rejected: [STATUS.Sent], published: [STATUS.Accepted, STATUS.Taken],
  offer_expired: [STATUS.Published], defaulted: [STATUS.Ceded] });

/** Gas the registry EOA always keeps; below it the phase signs nothing new (0.05 USDC). */
export const REGISTRY_GAS_RESERVE_WEI = 50_000_000_000_000_000n;
export const CHAIN_POLL_MS = 1500;
export const CHAIN_RETRY_MS = 15_000;
const ZERO = '0x0000000000000000000000000000000000000000';

export const registryRpc = createArcRpc({ unavailable: 'chain_rpc_unavailable', timeout: 'chain_rpc_timeout', rejected: 'chain_rpc_rejected' });

const WALLET_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** Operator Privy server wallet (REGISTRAR_ROLE + CESSION_ROLE): public ID and address only. */
export function registryWallet(env = process.env) {
  const walletId = env.FACTORING_REGISTRY_WALLET_ID?.trim() || '';
  const address = env.FACTORING_REGISTRY_OPERATOR?.trim() || '';
  if (!WALLET_ID.test(walletId)) throw new PaymentError('invalid_factoring_registry_wallet_id', 503);
  if (!ADDRESS.test(address)) throw new PaymentError('invalid_factoring_registry_operator', 503);
  return Object.freeze({ walletId, address: getAddress(address) });
}

/** NFT switch and registry address. The registry has no key of its own: Privy signs. */
export function registrySettings(env = process.env) {
  const enabled = (env.FACTORING_NFT_ENABLED?.trim() || 'false') === 'true';
  if (!enabled) return Object.freeze({ enabled: false, address: null });
  const address = env.FACTORING_REGISTRY_ADDRESS?.trim() || '';
  if (!ADDRESS.test(address)) throw new PaymentError('invalid_factoring_registry_address', 503);
  registryWallet(env);
  return Object.freeze({ enabled: true, address });
}

/** Privy returned bytes other than the exact transaction asked for, signed by the operator. */
export class RegistrySignerMismatch extends PaymentError {
  constructor() { super('chain_signer_mismatch', 502); }
}

/** Privy transaction fields for an ethers EIP-1559 transaction (quantities as hex). */
function privyTransaction(tx) {
  // A contract creation (the registry deploy) has no `to`.
  return { ...(tx.to ? { to: tx.to } : {}), nonce: tx.nonce, chainId: Number(tx.chainId), data: tx.data, type: 2,
    ...(tx.value ? { value: toBeHex(tx.value) } : {}), gasLimit: toBeHex(tx.gasLimit),
    maxFeePerGas: toBeHex(tx.maxFeePerGas), maxPriorityFeePerGas: toBeHex(tx.maxPriorityFeePerGas) };
}

/**
 * Signer backed by a Privy server wallet. It only signs: broadcasting stays here so the
 * nonce, persist-before-broadcast and identical-rebroadcast rules hold. The signed bytes
 * are accepted only if they carry exactly the requested transaction, from the expected
 * address, on the expected chain. The app secret stays inside the Privy client.
 */
export function privyRegistrySigner({ walletId, address, privy, network = NETWORK }) {
  if (!WALLET_ID.test(walletId || '')) throw new PaymentError('invalid_factoring_registry_wallet_id', 503);
  if (!ADDRESS.test(address || '')) throw new PaymentError('invalid_factoring_registry_operator', 503);
  const client = () => privy || getPaymentPrivy();
  let checked = false;
  // The wallet ID must belong to the configured address before anything is signed with it.
  const checkWallet = async () => {
    if (checked) return;
    let wallet;
    try { wallet = await client().walletApi.getWallet({ id: walletId }); }
    catch { throw new PaymentError('registry_signer_unavailable', 503); }
    if (wallet?.chainType !== 'ethereum' || !sameAddress(wallet?.address, address)) throw new PaymentError('invalid_factoring_registry_operator', 503);
    checked = true;
  };
  return Object.freeze({
    address: getAddress(address),
    async signTransaction(tx) {
      await checkWallet();
      let response;
      try { response = await client().walletApi.ethereum.signTransaction({ walletId, transaction: privyTransaction(tx) }); }
      catch { throw new PaymentError('registry_signer_unavailable', 503); }
      let signed;
      try { signed = Transaction.from(response?.signedTransaction); } catch { throw new RegistrySignerMismatch(); }
      if (!signed.signature || signed.unsignedSerialized !== tx.unsignedSerialized || !sameAddress(signed.from, address) ||
        signed.chainId !== BigInt(network.chainId)) throw new RegistrySignerMismatch();
      return signed.serialized;
    },
  });
}

let cachedSigner = null, cachedKey = null;
/** Server signer of the registry: the operator Privy server wallet, separate from the treasury key. */
export function registrySigner(env = process.env, privy) {
  const { walletId, address } = registryWallet(env);
  const key = `${walletId}:${address}`;
  if (privy) return privyRegistrySigner({ walletId, address, privy });
  if (cachedKey !== key) { cachedSigner = privyRegistrySigner({ walletId, address }); cachedKey = key; }
  return cachedSigner;
}

/** Calldata of one queued event. The arguments are re-validated against the closed key list. */
export function encodeChainEvent(event) {
  const a = chainArgs(event.kind, typeof event.args === 'string' ? JSON.parse(event.args) : event.args);
  const tokenId = BigInt(a.tokenId);
  try {
    switch (event.kind) {
      case 'register':
        return REGISTRY.encodeFunctionData('register', [tokenId, a.issuer, a.invoiceHash, a.frameworkHash, BigInt(a.nominalCents),
          a.issueDate, a.dueDate, a.fce, a.simulated]);
      case 'taken':
        return REGISTRY.encodeFunctionData('recordTaken', [tokenId, a.termsHash, a.assignmentHash, a.rateBps, a.feeBps, a.days,
          BigInt(a.discountCents), BigInt(a.advanceCents), BigInt(a.feeCents)]);
      case 'cede':
        return REGISTRY.encodeFunctionData('cede', [tokenId, a.investor, a.paymentEvidenceHash]);
      case 'collected':
        // The only way the registry burns a token (CESSION_ROLE, after the debtor paid the investor).
        return REGISTRY.encodeFunctionData('collect', [tokenId, a.evidenceHash]);
      default:
        return REGISTRY.encodeFunctionData('setStatus', [tokenId, SET_STATUS[event.kind], a.detail, a.evidenceHash]);
    }
  } catch { throw new PaymentError('chain_encode_failed', 422); }
}

function registryLogs(receipt, registryAddress) {
  const parsed = [];
  for (const log of receipt?.logs || []) {
    if (!sameAddress(log.address, registryAddress)) continue;
    try { parsed.push(REGISTRY.parseLog(log)); } catch { /* logs of other events are ignored */ }
  }
  return parsed;
}

/** True when the receipt carries exactly the registry logs this event must produce. */
export function verifyRegistryReceipt(receipt, event, registryAddress) {
  const a = chainArgs(event.kind, typeof event.args === 'string' ? JSON.parse(event.args) : event.args);
  const tokenId = BigInt(a.tokenId);
  const logs = registryLogs(receipt, registryAddress).filter(log => BigInt(log.args.tokenId) === tokenId);
  const has = (name, check = () => true) => logs.some(log => log.name === name && check(log.args));
  const changed = (from, to, evidence, detail = null) => has('InvoiceStatusChanged', x => from.includes(Number(x.from)) &&
    Number(x.to) === to && x.evidenceHash === evidence && (detail === null || Number(x.detail) === detail));
  switch (event.kind) {
    case 'register':
      return has('Transfer', x => x.from === ZERO && sameAddress(x.to, a.issuer)) &&
        has('InvoiceRegistered', x => sameAddress(x.issuer, a.issuer) && x.invoiceHash === a.invoiceHash && x.frameworkHash === a.frameworkHash &&
          String(x.nominalCents) === a.nominalCents && Number(x.issueDate) === a.issueDate && Number(x.dueDate) === a.dueDate &&
          x.fce === a.fce && x.simulated === a.simulated) &&
        changed([STATUS.None], STATUS.Sent, a.invoiceHash);
    case 'taken':
      return has('InvoiceTermsRecorded', x => x.termsHash === a.termsHash && x.assignmentHash === a.assignmentHash &&
          Number(x.rateBps) === a.rateBps && Number(x.feeBps) === a.feeBps && Number(x.termDays) === a.days &&
          String(x.discountCents) === a.discountCents && String(x.advanceCents) === a.advanceCents && String(x.feeCents) === a.feeCents) &&
        changed([STATUS.Published], STATUS.Taken, a.termsHash);
    case 'cede':
      return changed([STATUS.Taken], STATUS.PaymentsConfirmed, a.paymentEvidenceHash) &&
        has('Transfer', x => sameAddress(x.to, a.investor) && x.from !== ZERO) &&
        has('InvoiceCeded', x => sameAddress(x.to, a.investor) && x.paymentEvidenceHash === a.paymentEvidenceHash) &&
        changed([STATUS.PaymentsConfirmed], STATUS.Ceded, a.paymentEvidenceHash);
    case 'collected':
      return has('Transfer', x => x.to === ZERO && x.from !== ZERO) &&
        has('InvoiceCollected', x => x.paymentEvidenceHash === a.evidenceHash) &&
        changed([STATUS.Ceded, STATUS.Defaulted], STATUS.Collected, a.evidenceHash);
    default:
      return changed(SET_STATUS_FROM[event.kind], SET_STATUS[event.kind], a.evidenceHash, a.detail);
  }
}

/** Next registry nonce: never below the chain's pending count nor a nonce already saved for this signer. */
export async function nextRegistryNonce(db, signerAddress, network, rpc) {
  const chain = BigInt(await rpc('eth_getTransactionCount', [signerAddress, 'pending']));
  const { rows: [row] } = await db.query(`SELECT MAX(nonce)::text AS nonce FROM factoring_chain_events
    WHERE lower(signer_address)=lower($1) AND network=$2 AND nonce IS NOT NULL`, [signerAddress, network]);
  const saved = row?.nonce == null ? -1n : BigInt(row.nonce);
  return chain > saved ? chain : saved + 1n;
}

/** Durable commit of the signed transaction, before any broadcast (not inside an open transaction). */
async function saveSigned(db, event, fields) {
  const { rowCount } = await db.query(`UPDATE factoring_chain_events SET signer_address=$2,registry_address=$3,nonce=$4,signed_tx=$5,tx_hash=$6,
    status='broadcasting',attempts=attempts+1,last_error=NULL WHERE id=$1 AND tx_hash IS NULL AND status='pending'`,
  [event.id, fields.signer_address, fields.registry_address, fields.nonce, fields.signed_tx, fields.tx_hash]);
  if (!rowCount) throw new PaymentError('chain_event_changed', 409);
}

/**
 * One step of one queued event. Returns { confirmed, block } | { review } | { pending }.
 * adapters: rpc, signer, registryAddress, network, allowBroadcast, save (tests), nextNonce (tests).
 */
export async function settleChainEvent(db, event, adapters = {}) {
  const rpc = adapters.rpc || registryRpc, network = adapters.network || NETWORK;
  const signer = adapters.signer, registryAddress = adapters.registryAddress;
  const save = adapters.save || (fields => saveSigned(db, event, fields));
  if (!event.tx_hash) {
    if (adapters.allowBroadcast === false) return { pending: true };
    let data;
    try { data = encodeChainEvent(event); } catch { return { review: 'chain_encode_failed' }; }
    // Serialize nonce assignment for this signer across workers; the nonce is committed with the signed tx.
    const lock = `factoring-registry-nonce:${signer.address.toLowerCase()}`;
    await db.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [lock]);
    try {
      let estimate;
      try { estimate = await rpc('eth_estimateGas', [{ from: signer.address, to: registryAddress, data }]); }
      catch (error) {
        // The contract would revert: nothing is signed and no nonce is spent.
        if (error instanceof ArcRpcRejected) return { review: 'chain_estimate_failed' };
        throw error;
      }
      const [gasPrice, nonce] = await Promise.all([rpc('eth_gasPrice', []),
        (adapters.nextNonce || nextRegistryNonce)(db, signer.address, network.network, rpc)]);
      const tx = Transaction.from({ type: 2, chainId: network.chainId, to: registryAddress, data, value: 0n,
        nonce: Number(nonce), gasLimit: gasLimitWithMargin(estimate), ...feeFields({ gasPrice, network }) });
      let signedTx;
      try { signedTx = await signer.signTransaction(tx); }
      catch (error) {
        // The signer returned other bytes than the transaction asked for: nothing is saved or sent.
        if (error instanceof RegistrySignerMismatch) return { review: 'chain_signer_mismatch' };
        throw error;
      }
      const fields = { signer_address: signer.address, registry_address: registryAddress, nonce: String(nonce),
        signed_tx: signedTx, tx_hash: Transaction.from(signedTx).hash };
      await save(fields);
      Object.assign(event, fields, { status: 'broadcasting' });
    } finally {
      await db.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [lock]);
    }
  }
  const receipt = await rpc('eth_getTransactionReceipt', [event.tx_hash]);
  // Arc finality is deterministic: a receipt is final.
  if (receipt) {
    if (receipt.status !== '0x1') return { review: 'chain_event_reverted' };
    if (!verifyRegistryReceipt(receipt, event, event.registry_address || registryAddress)) return { review: 'chain_log_mismatch' };
    return { confirmed: true, block: String(BigInt(receipt.blockNumber)) };
  }
  const used = BigInt(await rpc('eth_getTransactionCount', [event.signer_address, 'latest']));
  // Another transaction consumed this nonce: the saved one can never land. Never re-sign blindly.
  if (used > BigInt(event.nonce)) return { review: 'chain_nonce_consumed' };
  if (adapters.allowBroadcast === false) return { pending: true };
  try { await rpc('eth_sendRawTransaction', [event.signed_tx]); }
  catch (error) { if (!alreadySubmitted(error)) throw error; }
  return { pending: true };
}

/** Eligible events: per invoice only the lowest unconfirmed seq, and only while nothing before it is stuck. */
async function eligibleEvents(db, network, at, limit) {
  return (await db.query(`SELECT e.id,e.invoice_id,e.seq,e.kind,e.args,e.network,e.registry_address,e.signer_address,e.status,
      e.nonce::text AS nonce,e.signed_tx,e.tx_hash,e.attempts
    FROM factoring_chain_events e
    WHERE e.network=$1 AND e.status IN ('pending','broadcasting') AND e.next_attempt_at<=$2
      AND NOT EXISTS (SELECT 1 FROM factoring_chain_events p WHERE p.invoice_id=e.invoice_id AND p.seq<e.seq AND p.status<>'confirmed')
    ORDER BY (e.status='broadcasting') DESC, e.created_at, e.invoice_id, e.seq LIMIT $3`, [network, at, limit])).rows;
}

async function toReview(db, event, reason, now) {
  await db.query(`UPDATE factoring_chain_events SET status='manual_review',last_error=$2 WHERE id=$1`, [event.id, reason]);
  await openReview(db, { invoiceId: event.invoice_id, chainEventId: event.id, reason, now });
}

/**
 * Phase 6 of the factoring worker. With FACTORING_NFT_ENABLED off nothing is
 * signed and the queue waits. Returns a summary without secrets.
 */
export async function runChainPhase(db, { settings, env = process.env, now = Date.now, rpc = registryRpc, signer, deadline,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), maxRounds = 20, log = console.error } = {}) {
  const summary = { signed: 0, confirmed: 0, reviews: 0, pending: 0, errors: 0 };
  if (!settings?.nftEnabled) return { skipped: 'nft_disabled', ...summary };
  const network = NETWORK, registryAddress = settings.registryAddress;
  const key = signer || registrySigner(env);
  await assertArcNetwork(rpc, network);
  const canSign = BigInt(await rpc('eth_getBalance', [key.address, 'latest'])) >= REGISTRY_GAS_RESERVE_WEI;
  const end = deadline ?? Date.now() + 60_000;
  for (let round = 0; round < maxRounds && Date.now() < end; round += 1) {
    const events = await eligibleEvents(db, network.network, iso(nowMs(now)), 25);
    if (!events.length) break;
    let progressed = false, waiting = false;
    for (const event of events) {
      if (Date.now() >= end) break;
      if (event.registry_address && !sameAddress(event.registry_address, registryAddress)) {
        await toReview(db, event, 'registry_address_changed', now); summary.reviews += 1; progressed = true; continue;
      }
      if (!event.tx_hash && !canSign) {
        // Low gas: nothing new is signed; already signed transactions are still followed.
        await openReview(db, { invoiceId: event.invoice_id, chainEventId: event.id, reason: 'registry_gas_low', now });
        summary.reviews += 1;
        continue;
      }
      const wasSigned = Boolean(event.tx_hash);
      try {
        const result = await settleChainEvent(db, event, { rpc, signer: key, registryAddress, network });
        if (!wasSigned && event.tx_hash) summary.signed += 1;
        const at = iso(nowMs(now));
        if (result.confirmed) {
          await db.query(`UPDATE factoring_chain_events SET status='confirmed',block=$2,confirmed_at=$3,last_error=NULL WHERE id=$1`,
            [event.id, result.block, at]);
          summary.confirmed += 1; progressed = true;
        } else if (result.review) {
          await toReview(db, event, result.review, now);
          summary.reviews += 1; progressed = true;
        } else {
          await db.query(`UPDATE factoring_chain_events SET last_error=NULL WHERE id=$1`, [event.id]);
          summary.pending += 1; waiting = true;
        }
      } catch (error) {
        summary.errors += 1;
        const code = /^[a-z0-9_]{2,64}$/.test(error?.code || '') ? error.code : 'chain_tracking_unavailable';
        // Never log RPC internals, signed transactions or key material.
        log('factoring_chain_event_failed', { kind: event.kind, code });
        await db.query(`UPDATE factoring_chain_events SET last_error=$2,next_attempt_at=$3 WHERE id=$1`,
          [event.id, code, iso(nowMs(now) + CHAIN_RETRY_MS)]);
      }
    }
    if (!progressed && !waiting) break;
    if (!progressed && waiting) await wait(CHAIN_POLL_MS);
  }
  return summary;
}
