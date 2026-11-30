// On-chain registry writer (plan T21) against an in-memory Arc node that applies
// the contract rules (test/factoring-arc.js). No network, no real keys, PGlite only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Transaction, Wallet, getAddress } from 'ethers';
import { createFactoringDb } from './factoring-db.js';
import { seedParties, fakeClock, pilotEnv, formInvoice, USERS, WALLETS } from './factoring-fixtures.js';
import { fakeAuthenticate, fakeGetUser, caller } from './factoring-http.js';
import { createFakeArc, REGISTRY_ADDRESS } from './factoring-arc.js';
import { APP_SECRET, WALLET_ID, fakePrivy } from './factoring-privy.js';
import { createInvoicesHandler } from '../netlify/functions/invoices.js';
import { createInvoiceOffersHandler } from '../netlify/functions/invoice-offers.js';
import { runFactoringWorker } from '../netlify/functions/lib/factoringWorker.js';
import { factoringSettings } from '../netlify/functions/lib/factoringConfig.js';
import { createSimulatedTwentyOne } from '../netlify/functions/lib/twentyOneMillions.js';
import { REGISTRY, STATUS, REGISTRY_GAS_RESERVE_WEI, encodeChainEvent, verifyRegistryReceipt, registrySettings, registrySigner,
  registryWallet, runChainPhase, settleChainEvent } from '../netlify/functions/lib/factoringRegistry.js';
import { resolveReview } from '../netlify/functions/lib/factoringAdmin.js';
import { invoiceTokenId } from '../netlify/functions/lib/factoringHashes.js';

const H = n => '0x' + String(n).repeat(64).slice(0, 64);

// The Privy server wallet API faked over a local key; the signer under test is the real one.
const privySigner = (key, options = {}) => {
  const privy = fakePrivy(options.signWith || key, { walletAddress: key.address, ...options });
  return { privy, signer: registrySigner({ FACTORING_REGISTRY_WALLET_ID: WALLET_ID, FACTORING_REGISTRY_OPERATOR: key.address }, privy) };
};

async function pilot(t, { balanceWei, signer = Wallet.createRandom() } = {}) {
  const { db, close } = await createFactoringDb();
  t.after(close);
  const parties = await seedParties(db);
  const now = fakeClock('2026-11-25T15:00:00Z');
  const env = pilotEnv();
  const client = createSimulatedTwentyOne();
  const arc = createFakeArc({ operator: signer.address, balanceWei });
  // D-16 only allows the NFT with live production payments; the chain phase is exercised here with
  // the simulated provider by enabling it in the settings object directly.
  const settings = { ...factoringSettings(env), nftEnabled: true, registryAddress: REGISTRY_ADDRESS };
  const logs = [];
  const log = (...entry) => logs.push(entry);
  const common = { db, now, env, authenticate: fakeAuthenticate, getUser: fakeGetUser, client, kick: async () => {} };
  const invoices = caller(createInvoicesHandler(common), 'invoices');
  const offers = caller(createInvoiceOffersHandler(common), 'invoice-offers');
  const chainOpts = { settings, now, rpc: arc.rpc, signer, wait: async () => {}, log };
  const worker = () => runFactoringWorker({ db, now, env, client, settings, rpc: arc.rpc, signer, wait: async () => {}, log });
  const chain = () => runChainPhase(db, chainOpts);
  const events = async id => (await db.query(`SELECT seq,kind,status,nonce::text AS nonce,tx_hash,signed_tx,last_error
    FROM factoring_chain_events WHERE invoice_id=$1 ORDER BY seq`, [id])).rows;
  const reviews = async id => (await db.query('SELECT id,reason,chain_event_id,resolved_at FROM factoring_reviews WHERE invoice_id=$1 ORDER BY created_at', [id])).rows;
  let n = 0;
  const issue = async () => {
    const created = await invoices(USERS.issuer, 'POST', '', { body: formInvoice(parties.debtor, { cbteNro: ++n }), key: true });
    assert.equal(created.status, 201);
    const sent = await invoices(USERS.issuer, 'POST', `/${created.body.invoice.id}/send`, { body: {} });
    assert.equal(sent.body.invoice.status, 'enviada');
    return created.body.invoice.id;
  };
  const accept = async id => assert.equal((await invoices(USERS.debtor, 'POST', `/${id}/accept`, { body: {} })).body.invoice.status, 'publicada');
  const take = async id => {
    const listed = await offers(USERS.investor, 'GET', '');
    const offer = listed.body.offers.find(o => o.invoice.id === id);
    const detail = await offers(USERS.investor, 'GET', `/${offer.offerId}`);
    const taken = await offers(USERS.investor, 'POST', `/${offer.offerId}/take`, { body: { expectedOutlay: detail.body.quote.outlay }, key: true });
    assert.equal(taken.status, 202);
  };
  const tokenOf = async id => (await db.query('SELECT token_id FROM invoices WHERE id=$1', [id])).rows[0].token_id;
  return { db, now, env, signer, arc, settings, logs, invoices, worker, chain, chainOpts, events, reviews, issue, accept, take, tokenOf };
}

test('the full cycle registers, cedes to the investor and burns the NFT once the debtor paid the investor', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  await p.accept(id);
  await p.take(id);
  await p.worker();
  const tokenId = await p.tokenOf(id);
  assert.equal(tokenId, invoiceTokenId(id));
  let token = p.arc.token(tokenId);
  assert.equal(token.status, STATUS.Ceded);
  assert.equal(token.owner.toLowerCase(), WALLETS.investor);
  assert.deepEqual((await p.events(id)).map(e => `${e.seq}:${e.kind}:${e.status}`),
    ['1:register:confirmed', '2:accepted:confirmed', '3:published:confirmed', '4:taken:confirmed', '5:cede:confirmed']);

  p.now.set('2026-12-25T13:00:00Z');
  assert.equal((await p.invoices(USERS.debtor, 'POST', `/${id}/pay`, { body: {}, key: true })).status, 202);
  const run = await p.worker();
  assert.equal(run.chain.confirmed, 1);
  assert.equal((await p.invoices(USERS.debtor, 'GET', `/${id}`)).body.invoice.status, 'cobrada');
  token = p.arc.token(tokenId);
  assert.equal(token.status, STATUS.Collected);
  assert.equal(token.owner, null, 'burned through collect');
  const all = await p.events(id);
  assert.deepEqual(all.map(e => `${e.kind}:${e.status}`).at(-1), 'collected:confirmed');
  // One signer, one strictly increasing nonce sequence, every transaction to the registry with no value.
  assert.deepEqual(all.map(e => e.nonce), ['0', '1', '2', '3', '4', '5']);
  for (const event of all) {
    const tx = Transaction.from(event.signed_tx);
    assert.equal(tx.to.toLowerCase(), REGISTRY_ADDRESS);
    assert.equal(tx.value, 0n);
    assert.equal(tx.type, 2);
    assert.ok(tx.maxFeePerGas >= 20_000_000_000n);
    assert.equal(tx.from, p.signer.address);
  }
  const burn = REGISTRY.parseTransaction({ data: Transaction.from(all.at(-1).signed_tx).data });
  assert.equal(burn.name, 'collect');
  // The key never reaches logs, rows or summaries.
  const secret = p.signer.privateKey.slice(2);
  assert.ok(!JSON.stringify(p.logs).includes(secret));
  assert.ok(!JSON.stringify(all).includes(secret));
  assert.ok(!JSON.stringify(run).includes(secret));
});

test('a signed event is persisted before any broadcast and only identical bytes are rebroadcast', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  p.arc.state.autoMine = false;
  const once = () => runChainPhase(p.db, { ...p.chainOpts, maxRounds: 1 });
  const first = await once();
  assert.equal(first.signed, 1);
  let [event] = await p.events(id);
  assert.equal(event.status, 'broadcasting');
  assert.deepEqual(p.arc.state.broadcasts, [event.signed_tx]);
  await once();
  await once();
  // Polling without a receipt rebroadcasts the exact same bytes; nothing is signed again.
  assert.deepEqual(p.arc.state.broadcasts, [event.signed_tx, event.signed_tx, event.signed_tx]);
  assert.equal((await p.events(id))[0].tx_hash, event.tx_hash);
  p.arc.state.autoMine = true;
  await p.chain();
  [event] = await p.events(id);
  assert.equal(event.status, 'confirmed');
  assert.equal(p.arc.state.broadcasts.length, 3, 'a confirmed event is not sent again');
});

test('a failed durable save never broadcasts and keeps the nonce free', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  const [row] = (await p.db.query('SELECT * FROM factoring_chain_events WHERE invoice_id=$1', [id])).rows;
  await assert.rejects(() => settleChainEvent(p.db, row, { rpc: p.arc.rpc, signer: p.signer, registryAddress: REGISTRY_ADDRESS,
    save: async () => { throw new Error('database unavailable'); } }), /database unavailable/);
  assert.equal(p.arc.state.broadcasts.length, 0);
  const [event] = await p.events(id);
  assert.equal(event.status, 'pending');
  assert.equal(event.nonce, null);
});

test('a nonce consumed by another transaction goes to review; resign only then, and the event lands with a new nonce', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  p.arc.state.autoMine = false;
  await p.chain();
  const [signed] = await p.events(id);
  const [review0] = await p.reviews(id);
  assert.equal(review0, undefined);
  // While the nonce is still free, resign is rejected.
  await p.db.query(`UPDATE factoring_chain_events SET status='manual_review' WHERE invoice_id=$1`, [id]);
  await p.db.query(`INSERT INTO factoring_reviews(invoice_id,chain_event_id,reason) SELECT invoice_id,id,'chain_nonce_consumed'
    FROM factoring_chain_events WHERE invoice_id=$1`, [id]);
  const [early] = await p.reviews(id);
  await assert.rejects(() => resolveReview(p.db, USERS.admin, early.id, { action: 'resign' }, { now: p.now, settings: p.settings, rpc: p.arc.rpc }),
    /chain_nonce_not_consumed/);
  await p.db.query(`UPDATE factoring_chain_events SET status='broadcasting' WHERE invoice_id=$1`, [id]);
  await p.db.query('DELETE FROM factoring_reviews WHERE invoice_id=$1', [id]);

  p.arc.consumeNonce(p.signer.address);
  await p.chain();
  let [event] = await p.events(id);
  assert.equal(event.status, 'manual_review');
  assert.equal(event.last_error, 'chain_nonce_consumed');
  assert.equal(event.tx_hash, signed.tx_hash, 'the saved transaction is kept for reconciliation');
  const [review] = await p.reviews(id);
  assert.equal(review.reason, 'chain_nonce_consumed');
  const sent = p.arc.state.broadcasts.length;
  await p.chain();
  assert.equal(p.arc.state.broadcasts.length, sent, 'an event under review is never rebroadcast or re-signed');

  const resolved = await resolveReview(p.db, USERS.admin, review.id, { action: 'resign' }, { now: p.now, settings: p.settings, rpc: p.arc.rpc });
  assert.equal(resolved.review.resolution, 'retried');
  const audit = (await p.db.query(`SELECT reason FROM factoring_audit WHERE invoice_id=$1 AND actor='admin'`, [id])).rows;
  assert.ok(audit.some(r => r.reason.includes(signed.tx_hash)));
  p.arc.state.autoMine = true;
  await p.chain();
  [event] = await p.events(id);
  assert.equal(event.status, 'confirmed');
  assert.equal(event.nonce, '1');
  assert.notEqual(event.tx_hash, signed.tx_hash);
});

test('resign is rejected for other reasons, for a hash that has a receipt and without a chain event', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  await p.chain();
  const [event] = await p.events(id);
  assert.equal(event.status, 'confirmed');
  await p.db.query(`UPDATE factoring_chain_events SET status='manual_review' WHERE invoice_id=$1`, [id]);
  await p.db.query(`INSERT INTO factoring_reviews(invoice_id,chain_event_id,reason) SELECT invoice_id,id,'chain_nonce_consumed'
    FROM factoring_chain_events WHERE invoice_id=$1`, [id]);
  const [landed] = await p.reviews(id);
  await assert.rejects(() => resolveReview(p.db, USERS.admin, landed.id, { action: 'resign' }, { now: p.now, settings: p.settings, rpc: p.arc.rpc }),
    /chain_receipt_exists/);
  await p.db.query(`INSERT INTO factoring_reviews(invoice_id,chain_event_id,reason) SELECT invoice_id,id,'chain_event_reverted'
    FROM factoring_chain_events WHERE invoice_id=$1`, [id]);
  const reverted = (await p.reviews(id)).find(r => r.reason === 'chain_event_reverted');
  for (const action of ['resign', 'retry'])
    await assert.rejects(() => resolveReview(p.db, USERS.admin, reverted.id, { action }, { now: p.now, settings: p.settings, rpc: p.arc.rpc }),
      /invalid_review_action/);
  await p.db.query(`INSERT INTO factoring_reviews(invoice_id,reason) VALUES($1,'fee_failed')`, [id]);
  const other = (await p.reviews(id)).find(r => r.reason === 'fee_failed');
  await assert.rejects(() => resolveReview(p.db, USERS.admin, other.id, { action: 'resign' }, { now: p.now, settings: p.settings, rpc: p.arc.rpc }),
    /invalid_review_action/);
  await assert.rejects(() => resolveReview(p.db, USERS.admin, other.id, { action: 'skip' }, { now: p.now, settings: p.settings, rpc: p.arc.rpc }),
    /invalid_body/);
});

test('a reverted receipt goes to review and blocks the next events of that invoice only', async t => {
  const p = await pilot(t);
  const first = await p.issue();
  p.arc.state.revertNext = true;
  await p.chain();
  const [event] = await p.events(first);
  assert.equal(event.status, 'manual_review');
  assert.equal(event.last_error, 'chain_event_reverted');
  await p.accept(first);
  const second = await p.issue();
  await p.chain();
  assert.deepEqual((await p.events(first)).map(e => e.status), ['manual_review', 'pending', 'pending'], 'nothing jumps ahead of a stuck seq');
  assert.deepEqual((await p.events(second)).map(e => e.status), ['confirmed']);
});

test('gas estimation that would revert opens a review without signing or spending a nonce', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  await p.chain();
  // A cede queued while the token is still Sent: the contract would revert.
  const tokenId = await p.tokenOf(id);
  const at = new Date(p.now()).toISOString();
  await p.db.query(`INSERT INTO factoring_chain_events(invoice_id,seq,kind,args,network,next_attempt_at,created_at)
    VALUES($1,2,'cede',$2,'arc-mainnet',$3,$3)`, [id, JSON.stringify({ tokenId, investor: WALLETS.investor, paymentEvidenceHash: H(4) }), at]);
  await p.chain();
  const events = await p.events(id);
  assert.deepEqual([events[1].status, events[1].last_error, events[1].nonce, events[1].tx_hash], ['manual_review', 'chain_estimate_failed', null, null]);
  assert.equal(p.arc.state.broadcasts.length, 1);
  const review = (await p.reviews(id)).find(r => r.reason === 'chain_estimate_failed');
  // retry puts it back in the queue (it reverts again here, so it returns to review).
  await resolveReview(p.db, USERS.admin, review.id, { action: 'retry' }, { now: p.now, settings: p.settings, rpc: p.arc.rpc });
  assert.equal((await p.events(id))[1].status, 'pending');
});

test('events are signed in queue order across invoices, one in flight per invoice and always the lowest seq', async t => {
  const p = await pilot(t);
  const a = await p.issue();
  p.now.advance({ seconds: 1 });
  const b = await p.issue();
  p.now.advance({ seconds: 1 });
  await p.accept(a);
  p.arc.state.autoMine = false;
  const run = await runChainPhase(p.db, { ...p.chainOpts, maxRounds: 1 });
  assert.equal(run.signed, 2, 'the register of each invoice; accepted waits for its register');
  assert.deepEqual((await p.events(a)).map(e => e.status), ['broadcasting', 'pending', 'pending']);
  assert.deepEqual((await p.events(b)).map(e => [e.status, e.nonce]), [['broadcasting', '1']]);
  assert.equal((await p.events(a))[0].nonce, '0');
  p.arc.state.autoMine = true;
  await p.chain();
  assert.deepEqual((await p.events(a)).map(e => [e.status, e.nonce]), [['confirmed', '0'], ['confirmed', '2'], ['confirmed', '3']]);
});

test('logs that do not match the event go to review', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  p.arc.state.tamperLogs = true;
  await p.chain();
  const [event] = await p.events(id);
  assert.equal(event.status, 'manual_review');
  assert.equal(event.last_error, 'chain_log_mismatch');
});

test('with the NFT off nothing is signed, and with low gas nothing new is signed', async t => {
  const p = await pilot(t);
  const id = await p.issue();
  const off = await runChainPhase(p.db, { ...p.chainOpts, settings: { ...p.settings, nftEnabled: false } });
  assert.equal(off.skipped, 'nft_disabled');
  assert.deepEqual(p.arc.state.calls, []);
  p.arc.state.balanceWei = REGISTRY_GAS_RESERVE_WEI - 1n;
  const low = await p.chain();
  assert.equal(low.signed, 0);
  assert.equal((await p.events(id))[0].status, 'pending');
  assert.equal((await p.reviews(id))[0].reason, 'registry_gas_low');
  p.arc.state.balanceWei = REGISTRY_GAS_RESERVE_WEI;
  await p.chain();
  assert.equal((await p.events(id))[0].status, 'confirmed');
});

test('a wrong chain stops the phase before signing', async t => {
  const p = await pilot(t);
  await p.issue();
  p.arc.state.chainId = '0x1';
  await assert.rejects(() => p.chain(), /arc_rpc_network_mismatch/);
  assert.equal(p.arc.state.broadcasts.length, 0);
});

test('every queued kind encodes to the registry function the contract expects', () => {
  const tokenId = invoiceTokenId('00000000-0000-4000-8000-000000000001');
  const status = { tokenId, detail: 0, evidenceHash: H(1) };
  const cases = [
    ['register', { tokenId, issuer: WALLETS.issuer, invoiceHash: H(1), frameworkHash: H(2), nominalCents: '1000000', issueDate: 20261120, dueDate: 20261225,
      fce: false, simulated: true }, 'register'],
    ['accepted', { ...status, detail: 2 }, 'setStatus', STATUS.Accepted],
    ['rejected', status, 'setStatus', STATUS.Rejected],
    ['published', status, 'setStatus', STATUS.Published],
    ['offer_expired', status, 'setStatus', STATUS.OfferExpired],
    ['defaulted', status, 'setStatus', STATUS.Defaulted],
    ['taken', { tokenId, termsHash: H(3), assignmentHash: H(4), rateBps: 3500, feeBps: 250, days: 30, discountCents: '27963', advanceCents: '972037',
      feeCents: '699' }, 'recordTaken'],
    ['cede', { tokenId, investor: WALLETS.investor, paymentEvidenceHash: H(5) }, 'cede'],
    ['collected', { ...status, evidenceHash: H(6) }, 'collect'],
  ];
  for (const [kind, args, fn, to] of cases) {
    const call = REGISTRY.parseTransaction({ data: encodeChainEvent({ kind, args }) });
    assert.equal(call.name, fn, kind);
    assert.equal(call.args.tokenId, BigInt(tokenId));
    if (to !== undefined) assert.equal(Number(call.args.to), to, kind);
  }
  assert.throws(() => encodeChainEvent({ kind: 'collected', args: { ...status, cuit: '30111111118' } }), /not allowed/);
  assert.throws(() => encodeChainEvent({ kind: 'register', args: { ...cases[0][1], nominalCents: '99999999999999999999' } }));
  assert.equal(verifyRegistryReceipt({ logs: [] }, { kind: 'collected', args: { ...status, evidenceHash: H(6) } }, REGISTRY_ADDRESS), false);
});

test('registry settings take the operator Privy wallet ID and address, never a key', () => {
  assert.deepEqual(registrySettings({}), { enabled: false, address: null });
  const on = { FACTORING_NFT_ENABLED: 'true', FACTORING_REGISTRY_ADDRESS: REGISTRY_ADDRESS };
  assert.throws(() => registrySettings({ ...on, FACTORING_REGISTRY_ADDRESS: 'bad' }), /registry_address/);
  assert.throws(() => registrySettings(on), /invalid_factoring_registry_wallet_id/);
  assert.throws(() => registrySettings({ ...on, FACTORING_REGISTRY_WALLET_ID: 'no spaces allowed' }), /invalid_factoring_registry_wallet_id/);
  assert.throws(() => registrySettings({ ...on, FACTORING_REGISTRY_WALLET_ID: WALLET_ID, FACTORING_REGISTRY_OPERATOR: '0x12' }),
    /invalid_factoring_registry_operator/);
  const operator = Wallet.createRandom().address.toLowerCase();
  assert.deepEqual(registrySettings({ ...on, FACTORING_REGISTRY_WALLET_ID: WALLET_ID, FACTORING_REGISTRY_OPERATOR: operator }),
    { enabled: true, address: REGISTRY_ADDRESS });
  assert.deepEqual(registryWallet({ FACTORING_REGISTRY_WALLET_ID: WALLET_ID, FACTORING_REGISTRY_OPERATOR: operator }),
    { walletId: WALLET_ID, address: getAddress(operator) });
});

test('the Privy server wallet signs every registry write; this side broadcasts the bytes it verified', async t => {
  const key = Wallet.createRandom();
  const { privy, signer } = privySigner(key);
  const p = await pilot(t, { signer });
  const id = await p.issue();
  await p.accept(id);
  const run = await p.chain();
  assert.equal(run.confirmed, 3);
  const all = await p.events(id);
  assert.deepEqual(all.map(e => e.status), ['confirmed', 'confirmed', 'confirmed']);
  for (const event of all) assert.equal(Transaction.from(event.signed_tx).from, key.address);
  // The wallet is checked once; each signature names the wallet and asks for Arc, EIP-1559, no value.
  assert.deepEqual(privy.calls.filter(([name]) => name === 'getWallet'), [['getWallet', { id: WALLET_ID }]]);
  const signs = privy.calls.filter(([name]) => name === 'signTransaction').map(([, input]) => input);
  assert.equal(signs.length, 3);
  for (const input of signs) {
    assert.equal(input.walletId, WALLET_ID);
    assert.equal(input.transaction.chainId, 5042);
    assert.equal(input.transaction.type, 2);
    assert.equal(input.transaction.to.toLowerCase(), REGISTRY_ADDRESS);
    assert.equal(input.transaction.value, undefined);
    assert.ok(BigInt(input.transaction.maxFeePerGas) >= 20_000_000_000n);
  }
  assert.deepEqual(signs.map(s => s.transaction.nonce), [0, 1, 2]);
  assert.deepEqual(p.arc.state.broadcasts, all.map(e => e.signed_tx), 'Privy only signs; every broadcast is ours');
});

test('a Privy signature that does not match the requested transaction goes to review without saving or broadcasting', async t => {
  const cases = [
    ['other calldata', { tamper: tx => { tx.data = '0x'; return tx; } }],
    ['other nonce', { tamper: tx => { tx.nonce += 7; return tx; } }],
    ['other chain', { tamper: tx => { tx.chainId = 1n; return tx; } }],
    ['other signer', { signWith: Wallet.createRandom() }],
  ];
  for (const [name, options] of cases) {
    await t.test(name, async st => {
      const key = Wallet.createRandom();
      const { signer } = privySigner(key, options);
      const p = await pilot(st, { signer });
      const id = await p.issue();
      await p.chain();
      const [event] = await p.events(id);
      assert.deepEqual([event.status, event.last_error, event.nonce, event.signed_tx], ['manual_review', 'chain_signer_mismatch', null, null]);
      assert.equal((await p.reviews(id))[0].reason, 'chain_signer_mismatch');
      assert.equal(p.arc.state.broadcasts.length, 0);
    });
  }
});

test('a wallet ID of another address or an unavailable Privy signs nothing and leaks no secret', async t => {
  const key = Wallet.createRandom();
  const wrong = privySigner(key, { walletAddress: Wallet.createRandom().address });
  const p = await pilot(t, { signer: wrong.signer });
  const id = await p.issue();
  const run = await p.chain();
  assert.equal(run.errors, 1);
  let [event] = await p.events(id);
  assert.deepEqual([event.status, event.last_error, event.nonce], ['pending', 'invalid_factoring_registry_operator', null]);
  assert.ok(!wrong.privy.calls.some(([name]) => name === 'signTransaction'), 'nothing is signed with an unverified wallet');

  const down = privySigner(key, { fail: true });
  await p.db.query(`UPDATE factoring_chain_events SET next_attempt_at=$1 WHERE invoice_id=$2`, [new Date(p.now()).toISOString(), id]);
  await runChainPhase(p.db, { ...p.chainOpts, signer: down.signer });
  [event] = await p.events(id);
  assert.deepEqual([event.status, event.last_error, event.nonce], ['pending', 'registry_signer_unavailable', null]);
  assert.equal(p.arc.state.broadcasts.length, 0);
  assert.ok(!JSON.stringify(p.logs).includes(APP_SECRET));
  assert.ok(!JSON.stringify(await p.events(id)).includes(APP_SECRET));
});
