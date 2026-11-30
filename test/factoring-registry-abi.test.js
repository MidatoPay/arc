import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Interface } from 'ethers';
import { REGISTRY } from '../netlify/functions/lib/factoringRegistry.js';

// The server encodes registry calls with REGISTRY (lib/factoringRegistry.js); the committed ABI
// (`forge inspect MidatoInvoiceRegistry abi --json`) must expose exactly the same selectors and
// topics, or a call would revert or a log would go unrecognized.
const abi = JSON.parse(await readFile(new URL('../contracts/abi/MidatoInvoiceRegistry.abi.json', import.meta.url), 'utf8'));
const committed = new Interface(abi);
const server = REGISTRY;

test('the committed registry ABI has every function and event the server uses, with the same selectors and topics', () => {
  server.forEachFunction(fn => {
    const onChain = committed.getFunction(fn.name);
    assert.ok(onChain, `missing function ${fn.name}`);
    assert.equal(onChain.selector, fn.selector, fn.name);
    assert.equal(onChain.stateMutability, 'nonpayable', `${fn.name} must not accept value`);
  });
  server.forEachEvent(event => {
    const onChain = committed.getEvent(event.name);
    assert.ok(onChain, `missing event ${event.name}`);
    assert.equal(onChain.topicHash, event.topicHash, event.name);
    // ethers reports a non-indexed input as false (JSON ABI) or null (human-readable signature).
    assert.deepEqual(onChain.inputs.map(input => Boolean(input.indexed)), event.inputs.map(input => Boolean(input.indexed)),
      `${event.name} indexed fields`);
  });
});

test('the registry has no payable entry point, no burn other than collect and no user transfer that does not revert', () => {
  const functions = abi.filter(entry => entry.type === 'function');
  assert.ok(!abi.some(entry => entry.type === 'receive' || entry.type === 'fallback'), 'no receive or fallback');
  assert.ok(functions.every(fn => fn.stateMutability !== 'payable'), 'no payable function');
  assert.ok(!functions.some(fn => /burn/i.test(fn.name)), 'collect is the only way to burn');
  // User transfer and approval entry points exist for ERC-721 compatibility but are pure: they always revert.
  // The 3-argument safeTransferFrom is not virtual in OpenZeppelin 5; it forwards to the 4-argument one,
  // which is pure and reverts (covered by the forge tests).
  const pure = name => functions.filter(fn => fn.name === name && !(name === 'safeTransferFrom' && fn.inputs.length === 3));
  for (const name of ['transferFrom', 'safeTransferFrom', 'approve', 'setApprovalForAll']) {
    assert.ok(pure(name).length > 0, `missing ${name}`);
    assert.ok(pure(name).every(fn => fn.stateMutability === 'pure'), `${name} must revert`);
  }
  for (const error of ['TransfersDisabled', 'InvalidTransition', 'InvalidRegistration', 'InvalidEvidence'])
    assert.ok(committed.getError(error), `missing error ${error}`);
});
