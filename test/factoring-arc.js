// Test helper (not a test file): an in-memory Arc node that only knows the
// invoice registry. It decodes each signed transaction, applies the same rules
// as contracts/src/MidatoInvoiceRegistry.sol and returns receipts with real
// registry logs, so the writer is tested end to end without network.
import { Transaction } from 'ethers';
import { NETWORK } from '../src/network.js';
import { ArcRpcRejected, hex } from '../netlify/functions/lib/arcRpc.js';
import { REGISTRY, STATUS } from '../netlify/functions/lib/factoringRegistry.js';

export const REGISTRY_ADDRESS = '0x' + '7e'.repeat(20);
const ZERO = '0x0000000000000000000000000000000000000000';
const SET_STATUS_RULES = [[STATUS.Sent, STATUS.Accepted, [1, 2]], [STATUS.Taken, STATUS.Published, [1, 2]],
  [STATUS.Sent, STATUS.Rejected, [0]], [STATUS.Accepted, STATUS.Published, [0]], [STATUS.Published, STATUS.OfferExpired, [0]],
  [STATUS.Ceded, STATUS.Defaulted, [0]]];

export function createFakeArc({ operator, balanceWei = 10n ** 18n, address = REGISTRY_ADDRESS } = {}) {
  const tokens = new Map(); // tokenId -> { status, owner }
  const mined = new Map(); // address -> count of mined nonces
  const mempool = new Map(); // hash -> tx
  const receipts = new Map();
  const state = { autoMine: true, block: 100, balanceWei, chainId: hex(NETWORK.chainId), broadcasts: [], calls: [], revertNext: null };
  const minedCount = who => mined.get(who.toLowerCase()) || 0;
  const pendingCount = who => minedCount(who) + [...mempool.values()].filter(tx => tx.from.toLowerCase() === who.toLowerCase()).length;

  // Executes one call against a copy-on-write view; returns logs or throws a revert.
  function execute(from, data, commit) {
    const call = REGISTRY.parseTransaction({ data });
    const a = call.args;
    const id = BigInt(a.tokenId);
    const token = tokens.get(id) || { status: STATUS.None, owner: null };
    const revert = reason => { throw new ArcRpcRejected('chain_rpc_rejected', { code: 3, message: `execution reverted: ${reason}` }); };
    if (from.toLowerCase() !== operator.toLowerCase()) revert('AccessControlUnauthorizedAccount');
    const logs = [], next = { ...token };
    const log = (name, values) => logs.push({ address, ...REGISTRY.encodeEventLog(REGISTRY.getEvent(name), values) });
    const status = (fromStatus, to, detail, evidence) => log('InvoiceStatusChanged', [id, fromStatus, to, detail, evidence]);
    switch (call.name) {
      case 'register':
        if (token.status !== STATUS.None || id === 0n || BigInt(a.nominalCents) === 0n || a.dueDate <= a.issueDate) revert('InvalidRegistration');
        next.status = STATUS.Sent; next.owner = a.issuer;
        log('Transfer', [ZERO, a.issuer, id]);
        log('InvoiceRegistered', [id, a.issuer, a.invoiceHash, a.frameworkHash, a.nominalCents, a.issueDate, a.dueDate, a.fce, a.simulated]);
        status(STATUS.None, STATUS.Sent, 0, a.invoiceHash);
        break;
      case 'setStatus': {
        const rule = SET_STATUS_RULES.find(([f, t]) => f === token.status && t === Number(a.to));
        if (!rule) revert('InvalidTransition');
        if (!rule[2].includes(Number(a.detail))) revert('InvalidDetail');
        next.status = Number(a.to);
        status(token.status, next.status, Number(a.detail), a.evidenceHash);
        break;
      }
      case 'recordTaken':
        if (token.status !== STATUS.Published) revert('InvalidTransition');
        next.status = STATUS.Taken;
        log('InvoiceTermsRecorded', [id, a.termsHash, a.assignmentHash, a.rateBps, a.feeBps, a.termDays, a.discountCents, a.advanceCents, a.feeCents]);
        status(STATUS.Published, STATUS.Taken, 0, a.termsHash);
        break;
      case 'cede':
        if (token.status !== STATUS.Taken) revert('InvalidTransition');
        if (a.investor.toLowerCase() === token.owner.toLowerCase()) revert('InvalidCession');
        status(STATUS.Taken, STATUS.PaymentsConfirmed, 0, a.paymentEvidenceHash);
        log('Transfer', [token.owner, a.investor, id]);
        log('InvoiceCeded', [id, token.owner, a.investor, a.paymentEvidenceHash]);
        status(STATUS.PaymentsConfirmed, STATUS.Ceded, 0, a.paymentEvidenceHash);
        next.status = STATUS.Ceded; next.owner = a.investor;
        break;
      case 'collect':
        if (![STATUS.Ceded, STATUS.Defaulted].includes(token.status)) revert('InvalidTransition');
        log('Transfer', [token.owner, ZERO, id]);
        log('InvoiceCollected', [id, token.owner, a.paymentEvidenceHash]);
        status(token.status, STATUS.Collected, 0, a.paymentEvidenceHash);
        next.status = STATUS.Collected; next.owner = null; // burned
        break;
      default: revert('unknown');
    }
    if (commit) tokens.set(id, next);
    return logs;
  }

  function mine() {
    const ordered = [...mempool.values()].sort((x, y) => x.nonce - y.nonce);
    for (const tx of ordered) {
      if (tx.nonce !== minedCount(tx.from)) continue; // a gap: waits for the missing nonce
      mempool.delete(tx.hash);
      mined.set(tx.from.toLowerCase(), tx.nonce + 1);
      state.block += 1;
      let logs = [], ok = true;
      if (state.revertNext) { ok = false; state.revertNext = null; }
      else { try { logs = execute(tx.from, tx.data, true); } catch { ok = false; } }
      // Simulates a receipt whose registry logs are not the expected ones (other token, other contract).
      if (ok && state.tamperLogs) { logs = logs.map(log => ({ ...log, address: '0x' + '99'.repeat(20) })); state.tamperLogs = false; }
      receipts.set(tx.hash, { status: ok ? '0x1' : '0x0', blockNumber: hex(state.block), logs: ok ? logs : [],
        gasUsed: '0x9c40', effectiveGasPrice: hex(20_000_000_000n) });
    }
  }

  const rpc = async (method, params = []) => {
    state.calls.push(method);
    switch (method) {
      case 'eth_chainId': return state.chainId;
      case 'eth_getBalance': return hex(state.balanceWei);
      case 'eth_gasPrice': return hex(20_000_000_000n);
      case 'eth_estimateGas': {
        const [{ from, to, data }] = params;
        if (to.toLowerCase() !== address.toLowerCase()) throw new ArcRpcRejected('chain_rpc_rejected', { code: 3, message: 'execution reverted' });
        execute(from, data, false);
        return '0x30000';
      }
      case 'eth_getTransactionCount': return hex(params[1] === 'latest' ? minedCount(params[0]) : pendingCount(params[0]));
      case 'eth_sendRawTransaction': {
        const tx = Transaction.from(params[0]);
        state.broadcasts.push(params[0]);
        if (receipts.has(tx.hash) || mempool.has(tx.hash)) throw new ArcRpcRejected('chain_rpc_rejected', { code: -32000, message: 'already known' });
        if (tx.nonce < minedCount(tx.from)) throw new ArcRpcRejected('chain_rpc_rejected', { code: -32000, message: 'nonce too low' });
        mempool.set(tx.hash, { hash: tx.hash, from: tx.from, nonce: tx.nonce, data: tx.data });
        return tx.hash;
      }
      case 'eth_getTransactionReceipt':
        if (state.autoMine) mine();
        return receipts.get(params[0]) || null;
      default: throw new Error(`unexpected RPC ${method}`);
    }
  };
  /** Another transaction of the same signer takes its next nonce (e.g. a manual send); queued ones are dropped. */
  const consumeNonce = who => {
    mined.set(who.toLowerCase(), minedCount(who) + 1);
    for (const [hash, tx] of mempool) if (tx.from.toLowerCase() === who.toLowerCase()) mempool.delete(hash);
  };
  return { rpc, state, tokens, receipts, mempool, mine, consumeNonce, token: id => tokens.get(BigInt(id)) };
}
