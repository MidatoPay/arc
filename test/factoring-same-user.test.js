// Simulated mode: one pilot user may be issuer, debtor and investor of the same invoice
// (sameUserRolesAllowed). With live payments the D-07 separation still holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createFactoringDb } from './factoring-db.js';
import { seedParties, fakeClock, pilotEnv, formInvoice, makeCuit, cvu, USERS, WALLETS } from './factoring-fixtures.js';
import { fakeAuthenticate, fakeGetUser, caller } from './factoring-http.js';
import { fakeProvider } from './factoring-provider.js';
import { createInvoicesHandler } from '../netlify/functions/invoices.js';
import { createInvoiceOffersHandler } from '../netlify/functions/invoice-offers.js';
import { factoringSettings, sameUserRolesAllowed } from '../netlify/functions/lib/factoringConfig.js';
import { createInvoice, getInvoice, listDebtors } from '../netlify/functions/lib/factoringService.js';
import { createTake, evaluateOffer, listOffers, processTake } from '../netlify/functions/lib/factoringTakes.js';

const SOLO = USERS.issuer;
const code = expected => error => { assert.equal(error.code, expected); return true; };

async function setup(t) {
  const { db, close } = await createFactoringDb();
  t.after(close);
  await seedParties(db);
  // The issuer of the fixtures also gets the debtor and investor roles, each with its own CUIT.
  const insert = (role, cuit, name, extra) => db.query(`INSERT INTO factoring_parties(user_id,role,cuit,legal_name,investor_type,kyc_status,
    tw_customer_id,cvu,terms_accepted_at) VALUES($1,$2,$3,$4,$5,'approved',$6,$7,now()) RETURNING id`,
  [SOLO, role, cuit, name, extra.investorType || null, extra.customer, extra.cvu || null]).then(r => r.rows[0].id);
  const soloDebtor = await insert('debtor', makeCuit('30', 40000004), 'Yo Deudora SA', { customer: 'cus_solo_debtor' });
  await insert('investor', makeCuit('30', 50000005), 'Yo Inversora SA', { investorType: 'persona_juridica', customer: 'cus_solo_investor', cvu: cvu('31') });
  const now = fakeClock();
  const env = pilotEnv();
  const settings = factoringSettings(env);
  const provider = fakeProvider();
  const common = { db, now, env, settings, authenticate: fakeAuthenticate, getUser: fakeGetUser, client: provider, kick: async () => {} };
  return { db, now, settings, provider, soloDebtor, invoices: caller(createInvoicesHandler(common), 'invoices'),
    offers: caller(createInvoiceOffersHandler(common), 'invoice-offers') };
}

test('simulated: one user issues, accepts and takes the same invoice, and it ends ceded', async t => {
  const s = await setup(t);
  assert.equal(sameUserRolesAllowed(s.settings), true);
  const debtors = (await s.invoices(SOLO, 'GET', '/debtors')).body.debtors;
  assert.ok(debtors.some(d => d.id === s.soloDebtor), 'the own debtor role is listed');

  const created = await s.invoices(SOLO, 'POST', '', { body: formInvoice(s.soloDebtor), key: true });
  assert.equal(created.status, 201);
  const id = created.body.invoice.id;
  assert.equal((await s.invoices(SOLO, 'POST', `/${id}/send`, { body: {} })).body.invoice.status, 'enviada');

  // The same user sees the issuer view by default and the debtor view on request.
  assert.ok('debtor' in (await s.invoices(SOLO, 'GET', `/${id}`)).body.invoice);
  const asDebtor = (await s.invoices(SOLO, 'GET', `/${id}`, { query: { as: 'debtor' } })).body.invoice;
  assert.ok('canPayFrom' in asDebtor && !('debtor' in asDebtor));
  assert.equal((await s.invoices(SOLO, 'GET', `/${id}`, { query: { as: 'admin' } })).body.error, 'invalid_view');
  assert.equal((await s.invoices(SOLO, 'POST', `/${id}/accept`, { body: {} })).body.invoice.status, 'publicada');

  const listed = (await s.offers(SOLO, 'GET', '')).body.offers;
  const offer = listed.find(o => o.invoice.id === id);
  assert.ok(offer, 'the own offer is visible');
  const detail = (await s.offers(SOLO, 'GET', `/${offer.offerId}`)).body;
  assert.equal(detail.quote.takeable, true);
  const taken = await s.offers(SOLO, 'POST', `/${offer.offerId}/take`, { body: { expectedOutlay: detail.quote.outlay }, key: true });
  assert.equal(taken.status, 202);
  await processTake(s.db, taken.body.take.id, { now: s.now, settings: s.settings, client: s.provider });
  assert.equal((await s.db.query('SELECT status FROM invoices WHERE id=$1', [id])).rows[0].status, 'cedida');
  const take = (await s.db.query('SELECT investor_wallet FROM invoice_takes WHERE id=$1', [taken.body.take.id])).rows[0];
  assert.equal(take.investor_wallet, WALLETS.issuer);
});

test('with live payments the same user is still blocked as debtor and as investor (D-07)', async t => {
  const s = await setup(t);
  const live = { ...s.settings, paymentsMode: 'live' };
  assert.equal(sameUserRolesAllowed(live), false);
  assert.equal(sameUserRolesAllowed({ ...s.settings, paymentsMode: 'disabled' }), false);
  await assert.rejects(() => createInvoice(s.db, SOLO, formInvoice(s.soloDebtor, { cbteNro: 9 }), randomUUID(), { now: s.now, settings: live }),
    code('debtor_not_listed'));
  assert.ok(!(await listDebtors(s.db, SOLO, { settings: live })).some(d => d.id === s.soloDebtor));
  assert.ok(!(await listDebtors(s.db, SOLO)).some(d => d.id === s.soloDebtor), 'no settings keeps the strict rule');

  // An offer published in simulated mode cannot be taken by its own issuer under live rules.
  const created = await s.invoices(SOLO, 'POST', '', { body: formInvoice(s.soloDebtor), key: true });
  const id = created.body.invoice.id;
  await s.invoices(SOLO, 'POST', `/${id}/send`, { body: {} });
  await s.invoices(SOLO, 'POST', `/${id}/accept`, { body: {} });
  const offerId = (await s.db.query('SELECT id FROM invoice_offers WHERE invoice_id=$1', [id])).rows[0].id;
  assert.ok(!(await listOffers(s.db, SOLO, { now: s.now, settings: live })).offers.some(o => o.offerId === offerId));
  await assert.rejects(() => createTake(s.db, SOLO, offerId, { expectedOutlay: '1.00' }, randomUUID(),
    { now: s.now, settings: live, client: s.provider, getUser: fakeGetUser }), code('self_take_not_allowed'));
  // Viewing as debtor never grants access to an outsider.
  await assert.rejects(() => getInvoice(s.db, USERS.investor, id, { settings: s.settings, as: 'debtor' }), code('invoice_not_found'));
  assert.equal(evaluateOffer({ offer: { status: 'open', expires_at: new Date(s.now() + 3_600_000), rate_bps: 3500, fee_bps: 250 },
    invoice: { status: 'publicada', issuer_user_id: SOLO, due_on: '2026-12-25', nominal_cents: '1000000', is_fce: false },
    investor: { user_id: SOLO }, debtorUserId: SOLO, now: s.now }).blockedReason, 'self_take_not_allowed');
});