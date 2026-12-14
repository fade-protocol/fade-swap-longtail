// The devnet wallet check (WalletCheck.tsx `runCheck`) and the devnet faucet (faucet.ts), offline:
// the devnet RPC is a stub that answers @solana/kit's JSON-RPC calls, the wallet is a Wallet
// Standard wallet in memory with a fresh key, and the clock is fixed. Each test pins what the check
// records for a wallet that signs, one that signs and sends, one that refuses, one whose signature
// does not verify, and the two-signer case (the wallet first, the page's key last, over the message
// the wallet returned, as every live swap), and that nothing reaches any other host.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type SignatureBytes,
  type TransactionMessage,
  type V1TransactionConfig,
} from '@solana/kit';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { DEVNET } from '../engine/devnet/network';
import { claimDevnetUsdc, faucetUrl } from './faucet';
import { runCheck, TESTS, TWO_SIGNERS_SEND, type CheckTest, type Run } from './WalletCheck';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const BLOCKHASH = 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N';
/** The blockhash a Phantom-like wallet refreshes the one built with. */
const REFRESHED = getBase58Decoder().decode(new Uint8Array(32).fill(7)) as Blockhash;
const LIGHTHOUSE = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');
const test = (id: CheckTest['id']) => TESTS.find((t) => t.id === id)!;

interface Chain {
  /** Every JSON-RPC call the check made, by method. */
  methods: string[];
  /** The transactions sent through the RPC, as decoded. */
  sent: ReturnType<ReturnType<typeof getTransactionDecoder>['decode']>[];
  /** What getSignatureStatuses answers for the signature asked. */
  status: { err: unknown; confirmationStatus: string } | null;
  /** The configurations of the unsigned simulations asked. */
  simulations: Record<string, unknown>[];
}

/** The devnet RPC, in memory: any request to another host fails the test. */
const stubRpc = (): Chain => {
  const chain: Chain = { methods: [], sent: [], status: { err: null, confirmationStatus: 'confirmed' }, simulations: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url !== DEVNET.rpcUrl) throw new Error(`the check reached ${url}, not the devnet RPC`);
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: string; method: string; params: unknown[] };
    chain.methods.push(method);
    const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200 });
    switch (method) {
      case 'getLatestBlockhash':
        return answer({ context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 } });
      case 'getMultipleAccounts':
        // Fade is not deployed on this chain: every account is missing
        return answer({ context: { slot: 1 }, value: (params[0] as string[]).map(() => null) });
      case 'simulateTransaction':
        chain.simulations.push(params[1] as Record<string, unknown>);
        return answer({ context: { slot: 1 }, value: { err: null, logs: [], accounts: null, unitsConsumed: SIMULATED_UNITS, loadedAccountsDataSize: SIMULATED_LOADED, returnData: null } });
      case 'sendTransaction': {
        const tx = getTransactionDecoder().decode(getBase64Encoder().encode(params[0] as string));
        chain.sent.push(tx);
        const first = Object.values(tx.signatures)[0]!;
        return answer(getBase58Decoder().decode(first));
      }
      case 'getSignatureStatuses':
        return answer({ context: { slot: 2 }, value: [chain.status && { slot: 2, confirmations: 1, ...chain.status }] });
      default:
        throw new Error(`the stub RPC does not answer ${method}`);
    }
  });
  return chain;
};

type Behaviour =
  | 'sign'
  | 'refuse'
  | 'badSignature'
  | 'emptyOthers'
  | 'fillOthers'
  | 'phantomLike'
  | 'changeInstruction'
  | 'addProgram'
  | 'lowerLimits'
  | 'computeBelowFloor'
  | 'loadedBelowFloor';

/** What the stub's unsigned simulation measures: the floors a wallet's own limits are held to. */
const SIMULATED_UNITS = 20_000;
const SIMULATED_LOADED = 100_000;
/** A v0 compute unit limit instruction (the compute budget's tag 2). */
const unitLimit = (units: number) => {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET, data } as Instruction;
};
/** The wallet's own limits in place of the page's: in v1 its header, in v0 its compute budget instruction. */
const limits = (units: number, loaded: number) => (m: { instructions: Instruction[]; config?: V1TransactionConfig }) => {
  if (m.config) m.config = { ...m.config, computeUnitLimit: units, loadedAccountsDataSizeLimit: loaded };
  else m.instructions = m.instructions.map((i) => (i.programAddress === COMPUTE_BUDGET && i.data?.[0] === 2 ? unitLimit(units) : i));
};

/** The message handed, read back and changed as `f` says, compiled with every slot empty: what a wallet that edits signs. */
const edited = (wire: Uint8Array, f: (m: { version: 0 | 1; blockhash: Blockhash; instructions: Instruction[]; config?: V1TransactionConfig }) => void) => {
  const tx = getTransactionDecoder().decode(wire);
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const m = decompileTransactionMessage(compiled) as TransactionMessage & { feePayer: { address: Address }; instructions: readonly Instruction[]; config?: V1TransactionConfig };
  const e = { version: compiled.version as 0 | 1, blockhash: compiled.lifetimeToken as Blockhash, instructions: [...m.instructions], config: m.config ? { ...m.config } : undefined };
  f(e);
  let out = pipe(
    createTransactionMessage({ version: e.version }) as TransactionMessage,
    (x) => setTransactionMessageFeePayer(m.feePayer.address, x),
    (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: e.blockhash, lastValidBlockHeight: 100n }, x),
    (x) => appendTransactionMessageInstructions(e.instructions, x),
  );
  if (e.config) out = setTransactionMessageConfig(e.config, out as typeof out & { version: 1 });
  return compileTransaction(out);
};

/**
 * A Wallet Standard wallet in memory: signs with its own key (keeping any signature already there),
 * or refuses, or returns a bad signature, or signs and empties every other slot (a wallet that
 * re-serialises without them), or signs and writes its own signature in every other slot; or, as
 * Phantom does, refreshes the blockhash, raises its priority fee and adds Lighthouse assertions,
 * one naming the page's key, and signs that; or changes the memo built, or adds a program's
 * instruction naming the page's key; or lowers the page's limits to what the simulation measured,
 * or one unit below it.
 */
const memoryWallet = async (behaviour: Behaviour, chain: Chain) => {
  const key: KeyPairSigner = await generateKeyPairSigner();
  const account: WalletAccount = { address: key.address, publicKey: new Uint8Array(32), chains: ['solana:devnet'], features: [] };
  const asked: string[] = [];
  /** What the wallet was handed to sign, as decoded. */
  const handed: ReturnType<ReturnType<typeof getTransactionDecoder>['decode']>[] = [];
  const sign = async (wire: Uint8Array) => {
    if (behaviour === 'refuse') throw Object.assign(new Error('User rejected the request.'), { name: 'WalletSignTransactionError' });
    handed.push(getTransactionDecoder().decode(wire));
    const otherSigners = (wire: Uint8Array) => Object.keys(getTransactionDecoder().decode(wire).signatures).filter((a) => a !== key.address) as Address[];
    const tx =
      behaviour === 'phantomLike'
        ? edited(wire, (m) => {
            m.blockhash = REFRESHED;
            m.instructions = [{ programAddress: LIGHTHOUSE, accounts: [{ address: key.address, role: AccountRole.READONLY }], data: new Uint8Array([3]) }, ...m.instructions];
            m.instructions.push({ programAddress: LIGHTHOUSE, accounts: otherSigners(wire).map((a) => ({ address: a, role: AccountRole.READONLY })), data: new Uint8Array([4]) });
            if (m.config) m.config.priorityFeeLamports = (m.config.priorityFeeLamports ?? 0n) + 1_000n;
            else {
              const price = new Uint8Array(9);
              price[0] = 3;
              new DataView(price.buffer).setBigUint64(1, 20_000n, true);
              m.instructions = [...m.instructions.filter((i) => !(i.programAddress === COMPUTE_BUDGET && i.data?.[0] === 3)), { programAddress: COMPUTE_BUDGET, data: price }];
            }
          })
        : behaviour === 'changeInstruction'
          ? edited(wire, (m) => {
              m.instructions = m.instructions.map((i) => (i.programAddress === address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr') ? { ...i, data: new Uint8Array([...i.data!, 33]) } : i));
            })
          : behaviour === 'addProgram'
            ? edited(wire, (m) => {
                m.instructions.push({ programAddress: address('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'), accounts: otherSigners(wire).map((a) => ({ address: a, role: AccountRole.WRITABLE_SIGNER })), data: new Uint8Array([1]) });
              })
            : behaviour === 'lowerLimits'
              ? edited(wire, limits(SIMULATED_UNITS, SIMULATED_LOADED))
              : behaviour === 'computeBelowFloor'
                ? edited(wire, limits(SIMULATED_UNITS - 1, SIMULATED_LOADED))
                : behaviour === 'loadedBelowFloor'
                  ? edited(wire, limits(SIMULATED_UNITS, SIMULATED_LOADED - 1))
                  : getTransactionDecoder().decode(wire);
    const signed = await partiallySignTransaction([key.keyPair], tx);
    const own = signed.signatures[key.address]!;
    const others = (sig: SignatureBytes | null) => Object.fromEntries(Object.keys(signed.signatures).map((a) => [a, a === key.address ? own : sig]));
    if (behaviour === 'badSignature') {
      const bad = new Uint8Array(own);
      bad[0] ^= 0xff;
      return new Uint8Array(getTransactionEncoder().encode({ ...signed, signatures: { ...signed.signatures, [key.address]: bad as SignatureBytes } }));
    }
    if (behaviour === 'emptyOthers') return new Uint8Array(getTransactionEncoder().encode({ ...signed, signatures: others(null) }));
    if (behaviour === 'fillOthers') return new Uint8Array(getTransactionEncoder().encode({ ...signed, signatures: others(own) }));
    return new Uint8Array(getTransactionEncoder().encode(signed));
  };
  const wallet = {
    version: '1.0.0',
    name: 'Memory wallet',
    icon: 'data:image/svg+xml;base64,',
    chains: ['solana:devnet'],
    accounts: [account],
    features: {
      'solana:signTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: ['legacy', 0],
        signTransaction: async (...inputs: { transaction: Uint8Array; chain?: string }[]) => {
          asked.push(`signTransaction ${inputs[0]!.chain}`);
          return Promise.all(inputs.map(async (i) => ({ signedTransaction: await sign(i.transaction) })));
        },
      },
      'solana:signAndSendTransaction': {
        version: '1.0.0',
        supportedTransactionVersions: ['legacy', 0],
        signAndSendTransaction: async (...inputs: { transaction: Uint8Array; chain?: string }[]) => {
          asked.push(`signAndSendTransaction ${inputs[0]!.chain}`);
          return Promise.all(
            inputs.map(async (i) => {
              const signed = await sign(i.transaction);
              const tx = getTransactionDecoder().decode(signed);
              chain.sent.push(tx);
              return { signature: new Uint8Array(tx.signatures[key.address]!) };
            }),
          );
        },
      },
    },
  } as unknown as Wallet;
  return { wallet, account, key, asked, handed };
};

/** Runs one check to its end: the check waits 6 s on the clock before it reads the status. */
const check = async (wallet: Wallet, account: WalletAccount, t: CheckTest, method: 'sign' | 'signAndSend'): Promise<Run> => {
  let done: Run | null = null;
  const p = runCheck(wallet, account, t, method).then((r) => (done = r));
  while (!done) {
    // signing uses WebCrypto, which settles on the event loop, not as a microtask
    await new Promise((r) => setImmediate(r));
    vi.advanceTimersByTime(1_000);
  }
  return p;
};

/** Every signature on a sent transaction verifies against its message. */
const allVerify = async (tx: Chain['sent'][number]) => {
  for (const [who, sig] of Object.entries(tx.signatures)) {
    if (!sig) return false;
    if (!(await verifySignature(await getPublicKeyFromAddress(who as never), sig, tx.messageBytes))) return false;
  }
  return true;
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the wallet check, a memo', () => {
  it.each(['memo-v1', 'memo-v0'] as const)('%s, signed by the wallet: the page checks it, sends it and reads its status', async (id) => {
    const chain = stubRpc();
    const w = await memoryWallet('sign', chain);
    const run = await check(w.wallet, w.account, test(id), 'sign');
    expect(run).toMatchObject({ test: id, method: 'sign', at: new Date(NOW).toISOString(), signed: true, returned: 'same', error: null, status: 'confirmed', note: null });
    expect(run.bytes).toBeGreaterThan(0);
    expect(w.asked).toEqual(['signTransaction solana:devnet']);
    expect(chain.methods).toEqual(['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses']);
    expect(chain.sent).toHaveLength(1);
    expect(run.signature).toBe(getBase58Decoder().decode(chain.sent[0]!.signatures[w.key.address]!));
    expect(await allVerify(chain.sent[0]!)).toBe(true);
  });

  it('signed and sent by the wallet: the page only reads the status', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('sign', chain);
    const run = await check(w.wallet, w.account, test('memo-v1'), 'signAndSend');
    expect(run).toMatchObject({ signed: true, returned: null, error: null, status: 'confirmed' });
    expect(w.asked).toEqual(['signAndSendTransaction solana:devnet']);
    expect(chain.methods).toEqual(['getLatestBlockhash', 'getSignatureStatuses']);
    expect(run.signature).toBe(getBase58Decoder().decode(chain.sent[0]!.signatures[w.key.address]!));
  });

  it('a transaction that failed on chain, and one not seen yet, read as such', async () => {
    const chain = stubRpc();
    chain.status = { err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: 'confirmed' };
    const w = await memoryWallet('sign', chain);
    expect((await check(w.wallet, w.account, test('memo-v1'), 'sign')).status).// @solana/kit reads every number of the answer as a bigint: the record writes them as strings
    toBe('failed: {"InstructionError":["0",{"Custom":"1"}]}');
    chain.status = null;
    expect((await check(w.wallet, w.account, test('memo-v1'), 'sign')).status).toBe('not seen yet');
  });

  it('a wallet that refuses: its error text is the record, nothing is sent', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('refuse', chain);
    const run = await check(w.wallet, w.account, test('memo-v1'), 'sign');
    expect(run).toMatchObject({ signed: false, error: 'WalletSignTransactionError: User rejected the request.', signature: null, status: null });
    expect(chain.methods).toEqual(['getLatestBlockhash']);
  });

  it('a signature that does not verify: recorded, never sent', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('badSignature', chain);
    const run = await check(w.wallet, w.account, test('memo-v0'), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'same', error: 'the signature does not verify', signature: null });
    expect(chain.sent).toHaveLength(0);
  });
  it('an account whose address is not one: the record says so, nothing is built or asked', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('sign', chain);
    const account = { ...w.account, address: 'not-an-address' } as WalletAccount;
    // resolves without the clock: the check never reaches a timer
    const run = await runCheck(w.wallet, account, test('memo-v1'), 'sign');
    expect(run).toMatchObject({ test: 'memo-v1', method: 'sign', at: new Date(NOW).toISOString(), signed: false, signature: null, status: null });
    expect(run.error).toMatch(/^SolanaError: Expected base58-encoded address string/);
    expect(w.asked).toEqual([]);
    expect(chain.methods).toEqual([]);
  });
});

describe('the wallet check, two signers: the wallet first, the page’s key last over what it returned, as every live swap', () => {
  /** What the wallet was handed: the message built, every slot empty, the page's key's too. */
  const handedEmpty = (handed: Chain['sent'][number]) => Object.values(handed.signatures).every((s) => s === null) && Object.keys(handed.signatures).length === 2;
  /** The page key's address: the transaction's other signer. */
  const pageKey = (tx: Chain['sent'][number], wallet: string) => Object.keys(tx.signatures).find((a) => a !== wallet) as Address;

  it.each(['signers2-v1', 'signers2-v0'] as const)('%s: simulated unsigned, the wallet handed every slot empty, the page’s key signs after, both sent', async (id) => {
    const chain = stubRpc();
    const w = await memoryWallet('sign', chain);
    const run = await check(w.wallet, w.account, test(id), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'same', error: null, status: 'confirmed', note: 'second signer\'s slot left empty, 2 slots' });
    // the unsigned simulation, before the wallet, signatures not verified
    expect(chain.methods).toEqual(['getLatestBlockhash', 'simulateTransaction', 'sendTransaction', 'getSignatureStatuses']);
    expect(chain.simulations).toEqual([expect.objectContaining({ sigVerify: false, replaceRecentBlockhash: false })]);
    expect(w.handed).toHaveLength(1);
    expect(handedEmpty(w.handed[0]!)).toBe(true);
    const sent = chain.sent[0]!;
    expect(Object.keys(sent.signatures)).toHaveLength(2);
    expect(await allVerify(sent)).toBe(true);
    // the message the wallet signed, unchanged: the page's key signed it as it was
    expect(Buffer.from(sent.messageBytes).equals(Buffer.from(w.handed[0]!.messageBytes))).toBe(true);
    expect(sent.signatures[pageKey(sent, w.key.address)]).not.toBeNull();
  });

  it.each(['signers2-v1', 'signers2-v0'] as const)('%s, a Phantom-like wallet (a refreshed blockhash, its own fee, Lighthouse naming the page’s key): accepted, sent with the page’s signature added', async (id) => {
    const chain = stubRpc();
    const w = await memoryWallet('phantomLike', chain);
    const run = await check(w.wallet, w.account, test(id), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'changed', error: null, status: 'confirmed', note: 'second signer\'s slot left empty, 2 slots' });
    const sent = chain.sent[0]!;
    expect(await allVerify(sent)).toBe(true);
    // sent: the wallet's own message, its blockhash the one it refreshed
    expect(Buffer.from(sent.messageBytes).equals(Buffer.from(w.handed[0]!.messageBytes))).toBe(false);
    expect(getCompiledTransactionMessageDecoder().decode(sent.messageBytes).lifetimeToken).toBe(REFRESHED);
    expect(run.signature).toBe(getBase58Decoder().decode(sent.signatures[w.key.address]!));
  });

  it('a wallet that returns the page key’s slot empty, as handed: accepted, both sent', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('emptyOthers', chain);
    const run = await check(w.wallet, w.account, test('signers2-v1'), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'same', error: null, status: 'confirmed', note: 'second signer\'s slot left empty, 2 slots' });
    expect(await allVerify(chain.sent[0]!)).toBe(true);
  });

  it('a wallet that writes in the page key’s slot: refused with its code, never signed by the page’s key, never sent', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('fillOthers', chain);
    const run = await check(w.wallet, w.account, test('signers2-v1'), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'same', error: 'not sent: authority-slot-filled', signature: null, note: 'second signer\'s slot filled by the wallet, 2 slots' });
    expect(chain.sent).toHaveLength(0);
  });

  it('a wallet that changes the memo built, or adds a program naming the page’s key: refused with its code, never sent', async () => {
    for (const [behaviour, code] of [
      ['changeInstruction', 'instruction-changed'],
      ['addProgram', 'instruction-added'],
    ] as const) {
      const chain = stubRpc();
      const w = await memoryWallet(behaviour, chain);
      const run = await check(w.wallet, w.account, test('signers2-v1'), 'sign');
      expect(run).toMatchObject({ signed: true, returned: 'changed', error: `not sent: ${code}`, signature: null });
      expect(chain.sent).toHaveLength(0);
    }
  });

  it.each(['signers2-v1', 'signers2-v0'] as const)('%s, a wallet that lowers the limits to what the simulation measured: accepted, sent with its own limits', async (id) => {
    const chain = stubRpc();
    const w = await memoryWallet('lowerLimits', chain);
    const run = await check(w.wallet, w.account, test(id), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'changed', error: null, status: 'confirmed' });
    const sent = chain.sent[0]!;
    expect(await allVerify(sent)).toBe(true);
    const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(sent.messageBytes)) as TransactionMessage & { instructions: readonly Instruction[]; config?: V1TransactionConfig };
    if (id === 'signers2-v1') expect(m.config).toMatchObject({ computeUnitLimit: SIMULATED_UNITS, loadedAccountsDataSizeLimit: SIMULATED_LOADED });
    else expect(m.instructions.find((i) => i.programAddress === COMPUTE_BUDGET && i.data?.[0] === 2)?.data).toEqual(unitLimit(SIMULATED_UNITS).data);
  });

  it.each([
    ['signers2-v1', 'computeBelowFloor', 'compute-limit-out-of-bounds'],
    ['signers2-v0', 'computeBelowFloor', 'compute-limit-out-of-bounds'],
    ['signers2-v1', 'loadedBelowFloor', 'loaded-data-limit-out-of-bounds'],
  ] as const)('%s, a wallet that sets %s: refused with %s, never signed by the page’s key, never sent', async (id, behaviour, code) => {
    const chain = stubRpc();
    const w = await memoryWallet(behaviour, chain);
    const run = await check(w.wallet, w.account, test(id), 'sign');
    expect(run).toMatchObject({ signed: true, returned: 'changed', error: `not sent: ${code}`, signature: null });
    expect(chain.sent).toHaveLength(0);
  });

  it('sign and send: not asked, the page’s key signs after the wallet, which cannot send what it does not hold', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('sign', chain);
    const run = await check(w.wallet, w.account, test('signers2-v1'), 'signAndSend');
    expect(run).toMatchObject({ signed: false, returned: null, error: TWO_SIGNERS_SEND, signature: null, status: null });
    expect(w.asked).toEqual([]);
    expect(chain.methods).toEqual([]);
  });
});

describe('the wallet check, a Fade entry', () => {
  it('where Fade is not readable: the error says so, and the wallet is never asked', async () => {
    const chain = stubRpc();
    const w = await memoryWallet('sign', chain);
    const run = await check(w.wallet, w.account, test('entry-v1'), 'sign');
    expect(run).toMatchObject({ signed: false, error: 'Fade is not readable on this network', signature: null, status: null });
    expect(w.asked).toEqual([]);
    expect(chain.methods).toEqual(['getMultipleAccounts']);
  });
});

describe('the devnet faucet', () => {
  const OWNER = '9ZaLgX8Fpsx7vpP3Ru75X9sCAZWt7qySw2ocs1UZgVNU';
  const faucet = (answer: () => Response | Promise<Response>) => {
    const asked: { url: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      asked.push({ url: String(input), init });
      return answer();
    });
    return asked;
  };

  it('posts the owner to Fade’s faucet through the dev server’s proxy, and reads what it sent', async () => {
    const asked = faucet(() => Response.json({ usdc: '100000000', sol: '500000000' }));
    expect(await claimDevnetUsdc(OWNER)).toBe('100 devnet USDC sent, and 0.5 devnet SOL.');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe('/fade-api/v1/faucet');
    expect(asked[0]!.init).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(String(asked[0]!.init!.body))).toEqual({ owner: OWNER });
  });

  it('USDC only: no SOL clause', async () => {
    faucet(() => Response.json({ usdc: '50000000' }));
    expect(await claimDevnetUsdc(OWNER)).toBe('50 devnet USDC sent.');
  });

  it('a claim too soon reads the time to try again; any other refusal reads its error', async () => {
    const retryAt = NOW + 3_600_000;
    faucet(() => Response.json({ error: 'rate limited', retryAt }, { status: 429 }));
    expect(await claimDevnetUsdc(OWNER)).toBe(`Not now: try again at ${new Date(retryAt).toLocaleTimeString()}.`);
    faucet(() => Response.json({ error: 'faucet empty' }, { status: 503 }));
    expect(await claimDevnetUsdc(OWNER)).toBe('Not now: faucet empty.');
    faucet(() => new Response('not json', { status: 500 }));
    expect(await claimDevnetUsdc(OWNER)).toBe('Not now: 500.');
  });

  it('in a devnet build, the devnet API Worker’s faucet route (the deployed demo has no proxy); in the dev server, its proxy', () => {
    expect(faucetUrl(false)).toBe('https://swap-api-devnet.fade.finance/v1/faucet');
    expect(faucetUrl(true)).toBe('/fade-api/v1/faucet');
  });

  it('an unreachable faucet', async () => {
    faucet(() => {
      throw new TypeError('fetch failed');
    });
    expect(await claimDevnetUsdc(OWNER)).toBe('The faucet cannot be reached from this page.');
  });
});
