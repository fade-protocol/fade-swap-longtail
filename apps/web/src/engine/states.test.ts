// M6 (docs/architecture.md §13): every message a mainnet swap can end on before it lands, held to
// the mainnet bundle check's rules, and the mappings that pick it: Fade's error codes from its IDL,
// the wallet's answers, the network's failures and the quote's retry schedule.
import { describe, expect, it } from 'vitest';
import { SolanaError, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR } from '@solana/kit';
import {
  FADE_ERROR__DRAWDOWN_BREAKER,
  FADE_ERROR__INTEGRATOR_CAP,
  FADE_ERROR__NOT_COUNCIL,
  FADE_ERROR__PAUSED,
  FADE_ERROR__PER_ENTRY_CAP,
  FADE_ERROR__REVEAL_BACKLOG,
  FADE_ERROR__SHARE_ACCOUNT_MISMATCH,
  FADE_ERROR__UTILISATION_BREAKER,
  FADE_ERROR__WRONG_NONCE,
  getFadeErrorMessage,
  type FadeError,
} from '@swapback/fade';
import * as fade from '@swapback/fade';
import { LIMITS_MOVED, PAUSED, SwapRefused, WALLET_CHANGED, WALLET_UNCHECKED, signedRefusal } from './fade/results';
import * as states from './states';
import { allStateCopy } from './statesCopy';

const {
  BUSY,
  CATCHING_UP,
  FADE_CODES_WORDED,
  FADE_REFUSED,
  NONCE_MOVED,
  OFFLINE,
  PREPARE_FAILED,
  QUOTE_FAILED,
  ROUTE_UNCHECKED,
  SHARE_ACCOUNT_MISMATCH,
  SIGN_ONLY,
  SWAPS_UNAVAILABLE,
  TOO_LARGE,
  TWO_SIGNERS,
  UNSPENT_INPUT,
  VAULT_FULL,
  WALLET_DECLINED,
  WALLET_FAILED,
  WOULD_FAIL,
  busyOrOffline,
  fadeErrorOf,
  fadeRefusal,
  noticeOf,
  retryDelayMs,
  routeRefusal,
  walletRefusal,
} = states;

/** Every message of the states: the module's strings, the results' copy and the generated ones (`allStateCopy`). */
const ALL_COPY = allStateCopy();

describe('the copy of every state', () => {
  // its bundle check rules: scripts/check-bundle.test.mjs, 'the copy of every M6 state'
  it('never promises a reward, and says nothing was sent only before a send', () => {
    expect(ALL_COPY.length).toBeGreaterThan(40);
    for (const s of ALL_COPY) {
      expect(s, s).not.toMatch(/\bguarantee|\byou will (get|receive)/i);
      expect(s, s).toMatch(/^[A-Z0-9]/);
      expect(s, s).toMatch(/[.]$/);
    }
    // the two messages of a swap that may have landed never claim nothing was sent
    for (const s of [states.SENT_UNKNOWN, states.SWAP_FAILED]) expect(s).not.toMatch(/nothing/i);
  });
});

describe("Fade's refusals, from its IDL's error codes", () => {
  const program = 'GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW';
  const ixs = [{ programAddress: 'ComputeBudget111111111111111111111111111111' }, { programAddress: program }, { programAddress: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }];

  it('reads the code of a failure in Fade’s own instruction only, whether the RPC gives numbers or bigints', () => {
    expect(fadeErrorOf({ InstructionError: [1, { Custom: 6027 }] }, ixs, program)).toBe(6027);
    expect(fadeErrorOf({ InstructionError: [1n, { Custom: 6027n }] }, ixs, program)).toBe(6027);
    // Jupiter's slippage is not Fade's to word
    expect(fadeErrorOf({ InstructionError: [2, { Custom: 6001 }] }, ixs, program)).toBeNull();
    expect(fadeErrorOf({ InstructionError: [1, 'InvalidAccountData'] }, ixs, program)).toBeNull();
    expect(fadeErrorOf('AccountNotFound', ixs, program)).toBeNull();
    expect(fadeErrorOf(null, ixs, program)).toBeNull();
  });

  it('words ShareAccountMismatch and every refusal an entry can meet', () => {
    expect(fadeRefusal(FADE_ERROR__SHARE_ACCOUNT_MISMATCH)).toBe(SHARE_ACCOUNT_MISMATCH);
    expect(SHARE_ACCOUNT_MISMATCH).toMatch(/another wallet/);
    expect(fadeRefusal(FADE_ERROR__PAUSED)).toBe(PAUSED);
    expect(fadeRefusal(FADE_ERROR__PER_ENTRY_CAP)).toBe(LIMITS_MOVED);
    expect(fadeRefusal(FADE_ERROR__INTEGRATOR_CAP)).toBe(LIMITS_MOVED);
    expect(fadeRefusal(FADE_ERROR__UTILISATION_BREAKER)).toBe(VAULT_FULL);
    expect(fadeRefusal(FADE_ERROR__DRAWDOWN_BREAKER)).toBe(VAULT_FULL);
    expect(fadeRefusal(FADE_ERROR__REVEAL_BACKLOG)).toBe(CATCHING_UP);
    expect(fadeRefusal(FADE_ERROR__WRONG_NONCE)).toBe(NONCE_MOVED);
    // a code no entry meets reads as a plain refusal
    expect(fadeRefusal(FADE_ERROR__NOT_COUNCIL)).toBe(FADE_REFUSED);
    expect(fadeRefusal(1)).toBe(FADE_REFUSED);
  });

  // the founder's USDC to SOL swap of 9 December 2026, simulated on mainnet: Fade's open_entry
  // creating the entry account through the System program, from a wallet with too little SOL
  const NOT_ENOUGH_LAMPORTS = { InstructionError: [1, { Custom: 1 }] };
  const NOT_ENOUGH_LAMPORTS_LOGS = [
    `Program ${program} invoke [1]`,
    'Program 11111111111111111111111111111111 invoke [2]',
    'Transfer: insufficient lamports 856425, need 5953760',
    'Program 11111111111111111111111111111111 failed: custom program error: 0x1',
    `Program ${program} failed: custom program error: 0x1`,
  ];

  it('never reads a System or Token error raised inside Fade’s instruction as one of Fade’s codes', () => {
    expect(fadeErrorOf(NOT_ENOUGH_LAMPORTS, ixs, program)).toBeNull();
    for (const code of [0, 1, 2, 17, 5999]) expect(fadeErrorOf({ InstructionError: [1, { Custom: code }] }, ixs, program), String(code)).toBeNull();
    expect(fadeErrorOf({ InstructionError: [1, { Custom: 6000 }] }, ixs, program)).toBe(6000);
  });

  it('reads a wallet short of SOL as that, in plain words, never as Fade refusing', () => {
    expect(states.solShortOf(NOT_ENOUGH_LAMPORTS, NOT_ENOUGH_LAMPORTS_LOGS)).toBe(true);
    expect(states.simulationRefusal(NOT_ENOUGH_LAMPORTS, NOT_ENOUGH_LAMPORTS_LOGS, ixs, program)).toBe(states.NOT_ENOUGH_SOL);
    expect(states.NOT_ENOUGH_SOL).not.toBe(FADE_REFUSED);
    expect(states.NOT_ENOUGH_SOL).toMatch(/SOL/);
    expect(states.NOT_ENOUGH_SOL).toMatch(/nothing was sent/i);
    // the fee payer that cannot pay the fee, or would end below its rent-exempt balance
    expect(states.solShortOf('InsufficientFundsForFee', [])).toBe(true);
    expect(states.solShortOf({ InsufficientFundsForRent: { account_index: 0 } }, [])).toBe(true);
    // another account short of rent is not the wallet's SOL
    expect(states.solShortOf({ InsufficientFundsForRent: { account_index: 3 } }, [])).toBe(false);
    // a Custom 1 that is not the System program's (SPL Token's insufficient funds: USDC) is not SOL
    expect(states.solShortOf(NOT_ENOUGH_LAMPORTS, ['Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1'])).toBe(false);
    expect(states.simulationRefusal(NOT_ENOUGH_LAMPORTS, [], ixs, program)).toBe(WOULD_FAIL);
    // any other code below Fade's range, in Fade's instruction: the swap would fail, not Fade's refusal
    expect(states.simulationRefusal({ InstructionError: [1, { Custom: 17 }] }, [], ixs, program)).toBe(WOULD_FAIL);
    expect(states.simulationRefusal({ InstructionError: [1, { Custom: FADE_ERROR__WRONG_NONCE }] }, [], ixs, program)).toBe(NONCE_MOVED);
    expect(states.simulationRefusal({ InstructionError: [2, { Custom: 6001 }] }, [], ixs, program)).toBe(WOULD_FAIL);
  });

  it('says how much SOL a swap needs, rounded up, never down', () => {
    expect(states.notEnoughSol(11_234_567n)).toMatch(/about 0\.012 SOL/);
    expect(states.notEnoughSol(11_000_000n)).toMatch(/about 0\.011 SOL/);
    expect(states.notEnoughSol(1_500_000_001n)).toMatch(/about 1\.501 SOL/);
    expect(states.notEnoughSol(11_000_000n)).toMatch(/nothing was sent/i);
  });

  it('gives every code of Fade’s IDL its own copy or a deliberate plain refusal, never both and never neither', () => {
    const idl = Object.entries(fade)
      .filter(([k, v]) => k.startsWith('FADE_ERROR__') && typeof v === 'number')
      .map(([, v]) => v as number);
    expect(idl.length).toBeGreaterThan(90);
    const worded = new Set(FADE_CODES_WORDED);
    const generic = new Set(states.FADE_CODES_GENERIC);
    for (const code of idl) expect(worded.has(code) !== generic.has(code), `${code} ${getFadeErrorMessage(code as FadeError)}`).toBe(true);
    for (const code of [...worded, ...generic]) expect(idl, String(code)).toContain(code);
    for (const code of generic) expect(fadeRefusal(code)).toBe(FADE_REFUSED);
    for (const code of worded) expect(fadeRefusal(code)).not.toBe(FADE_REFUSED);
  });

  it('names only codes the IDL defines', () => {
    for (const code of FADE_CODES_WORDED) expect(getFadeErrorMessage(code as FadeError), String(code)).toMatch(/\w/);
  });
});

describe('the engine’s own refusals', () => {
  it('reads the verifier’s and the preflight’s reasons as plain copy, never their account names', () => {
    expect(routeRefusal('the transaction names 70 accounts, above 64')).toBe(TOO_LARGE);
    expect(routeRefusal('the transaction is 4200 bytes')).toBe(TOO_LARGE);
    expect(routeRefusal('the swap would fail on chain')).toBe(WOULD_FAIL);
    expect(routeRefusal('the route leaves part of the input unspent')).toBe(UNSPENT_INPUT);
    expect(routeRefusal('the route invokes a program Fade Swap does not know (9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin)')).toBe(ROUTE_UNCHECKED);
  });

  it('reads each refusal of the wallet’s bytes as one of two sentences, its check’s code kept for "Details" only', () => {
    // every code of the wallet-first check (verifyWalletFirst) and of the buyer-only one (verifySigned)
    const changed = [
      'message-changed',
      'version-changed',
      'over-limits',
      'fee-payer-changed',
      'signers-changed',
      'authority-slot-filled',
      'lookup-tables-changed',
      'config-changed',
      'compute-limit-out-of-bounds',
      'loaded-data-limit-out-of-bounds',
      'priority-fee-out-of-bounds',
      'instruction-added',
      'lighthouse-not-assertion',
      'instruction-missing',
      'writable-changed',
      'instruction-reordered',
      'instruction-changed',
      'extra-signature',
      'version-or-config-changed',
    ] as const;
    const unchecked = ['not-a-transaction', 'buyer-not-signed', 'buyer-signature-invalid', 'composition-refused'] as const;
    for (const code of changed) expect(signedRefusal(code)).toMatchObject({ userMessage: WALLET_CHANGED, kind: 'refused', detail: code, why: null });
    for (const code of unchecked) expect(signedRefusal(code)).toMatchObject({ userMessage: WALLET_UNCHECKED, kind: 'refused', detail: code, why: null });
    // the notice the screen shows: the sentence, and the code apart from it
    const n = noticeOf(signedRefusal('message-changed'), PREPARE_FAILED);
    expect(n).toEqual({ kind: 'refused', message: WALLET_CHANGED, retryAfterSecs: null, detail: 'message-changed' });
    expect(n.message).not.toContain('message-changed');
    // a refusal without a code carries none
    expect(noticeOf(new SwapRefused(WALLET_CHANGED), PREPARE_FAILED)).not.toHaveProperty('detail');
  });

  it('reads each wallet answer as one message, the two-signer refusal its own', () => {
    expect(walletRefusal({ code: 4001, message: 'User rejected the request.' })).toBe(WALLET_DECLINED);
    expect(walletRefusal(new Error('Transaction cancelled'))).toBe(WALLET_DECLINED);
    expect(walletRefusal(new Error('Transaction requires additional signers'))).toBe(TWO_SIGNERS);
    expect(walletRefusal(new Error('Missing signature for public key 9xQe...'))).toBe(TWO_SIGNERS);
    expect(walletRefusal(new Error('unknown signer in the transaction'))).toBe(TWO_SIGNERS);
    // useWallet's own answer for a wallet without solana:signTransaction
    expect(walletRefusal(new Error('This wallet cannot sign a transaction without sending it.'))).toBe(SIGN_ONLY);
    expect(walletRefusal(new Error('Something went wrong'))).toBe(WALLET_FAILED);
  });
});

describe('a network or RPC outage, and the Worker being busy', () => {
  const http = (statusCode: number) => new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, { headers: new Headers(), message: 'x', statusCode });

  it('reads a failed fetch, a timeout and a 5xx as an outage; a 429 as busy; a 503 of the proxy as off', () => {
    expect(noticeOf(new TypeError('Failed to fetch'), QUOTE_FAILED)).toEqual({ kind: 'offline', message: OFFLINE, retryAfterSecs: null });
    expect(noticeOf(new DOMException('signal timed out', 'TimeoutError'), QUOTE_FAILED)).toMatchObject({ kind: 'offline', message: OFFLINE });
    expect(busyOrOffline(http(502), null)).toMatchObject({ kind: 'offline', userMessage: OFFLINE });
    expect(busyOrOffline(http(429), 9)).toMatchObject({ kind: 'busy', userMessage: BUSY, retryAfterSecs: 9 });
    expect(busyOrOffline(http(503), null)).toMatchObject({ kind: 'paused', userMessage: SWAPS_UNAVAILABLE });
    expect(busyOrOffline(new Error('a bug'), null)).toBeNull();
    // a code bug is no outage: not retried, not "cannot reach the network"
    expect(noticeOf(new TypeError("Cannot read properties of undefined (reading 'x')"), QUOTE_FAILED)).toMatchObject({ kind: 'refused', message: QUOTE_FAILED });
    expect(noticeOf(new TypeError('NetworkError when attempting to fetch resource.'), QUOTE_FAILED)).toMatchObject({ kind: 'offline' });
    expect(noticeOf(new TypeError('Load failed'), QUOTE_FAILED)).toMatchObject({ kind: 'offline' });
    // once the swap may have been sent, an outage never reads as "nothing has been sent"
    expect(noticeOf(new TypeError('Failed to fetch'), QUOTE_FAILED, true)).toEqual({ kind: 'refused', message: states.SENT_UNKNOWN, retryAfterSecs: null });
    expect(noticeOf(new Error('a bug'), QUOTE_FAILED)).toEqual({ kind: 'refused', message: QUOTE_FAILED, retryAfterSecs: null });
    expect(noticeOf(new SwapRefused(BUSY, 'busy', 4), QUOTE_FAILED)).toEqual({ kind: 'busy', message: BUSY, retryAfterSecs: 4 });
  });

  it('retries a quote 3 s, 6 s, 12 s, 24 s and 48 s later, never sooner than Retry-After, then stops', () => {
    expect([0, 1, 2, 3, 4, 5].map((a) => retryDelayMs(a, null))).toEqual([3_000, 6_000, 12_000, 24_000, 48_000, null]);
    expect(retryDelayMs(0, 20)).toBe(20_000);
    // a Retry-After beyond a minute is held to a minute: the buyer sees the next try
    expect(retryDelayMs(0, 600)).toBe(60_000);
    expect(retryDelayMs(5, 1)).toBeNull();
  });
});
