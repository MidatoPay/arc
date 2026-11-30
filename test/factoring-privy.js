// Stand-in for the Privy server wallet API used by the registry signer. It signs with a local
// key whatever it is asked to sign. No network, no real credentials.
import { Transaction } from 'ethers';

export const WALLET_ID = 'id2tptkqrxd39qo9j423etij';
export const APP_SECRET = 'privy-app-secret-never-logged';

/** `tamper` changes the transaction before signing; `walletAddress` is what getWallet reports; `fail` makes signing throw. */
export function fakePrivy(key, { tamper, walletAddress, fail } = {}) {
  const calls = [];
  return { calls, walletApi: {
    getWallet: async input => {
      calls.push(['getWallet', input]);
      return { id: input.id, chainType: 'ethereum', address: walletAddress ?? key.address };
    },
    ethereum: {
      signTransaction: async input => {
        calls.push(['signTransaction', input]);
        if (fail) throw new Error(`privy said no to ${APP_SECRET}`);
        const t = input.transaction;
        let tx = Transaction.from({ type: t.type, chainId: t.chainId, to: t.to ?? null, nonce: t.nonce, data: t.data, value: t.value ?? 0n,
          gasLimit: t.gasLimit, maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas });
        if (tamper) tx = tamper(tx);
        return { signedTransaction: await key.signTransaction(tx), encoding: 'rlp' };
      },
    },
  } };
}
