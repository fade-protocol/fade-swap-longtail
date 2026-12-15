// M6 (docs/architecture.md §4, §13): the swap screen in each state a mainnet swap can meet before
// it lands, rendered from the notice the engine's answer gives (engine/states.ts) and read as the
// buyer reads it: its copy, and whether a swap button is there at all.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../engine/live/api';
import { apiRefusal } from '../engine/live/engine';
import { costOfValue, planEntry, usdc, type EntryLimits } from '../engine/entryPlan';
import { NO_ROOM, SwapRefused, WALLET_CHANGED, WALLET_UNCHECKED, signedRefusal } from '../engine/fade/results';
import { BUSY, NO_USDC_CONVERSION, OFFLINE, QUOTE_FAILED, RETRYING, RETRY_LATER, SHARE_ACCOUNT_MISMATCH, SWAP_AGAIN_SOON, SWAP_PAUSED, TWO_SIGNERS, busyOrOffline, fadeRefusal, noticeOf, unsupportedRefusal, walletRefusal, type Notice } from '../engine/states';
import type { ShapeId } from '../engine/rewards';
import type { Balances, Quote, Token } from '../engine/types';
import { SwapScreen, amountSize, balanceText, closedNote, entryPaidBy, feeOnTopText, notEnoughText, payTokenFeeOf, rateText, shortfall, tokenFeeNote, tokenFeeText, usableBalances } from './SwapScreen';
import { TokenSheet } from './TokenSheet';
import { ISSUER_CONTROL_TITLE, aFee, IssuerControlSheet, TOKEN_FEE_INTRO, TOKEN_FEE_NOT_FADE, TOKEN_FEE_TITLE, TokenFeeSheet, buyAfterFeeText, highFee, highFeeLine, highFeeSides, issuerControlLine, issuerControlText, leavesWallet, payDebitText, pickerFeeTag, sellFees, sellTwiceText, tokenFeeChange } from './TokenFacts';
// @ts-expect-error the bundle check is plain JavaScript, without types
import { UNBACKED_CLAIMS } from '../../scripts/check-bundle.mjs';
import { WALLET_FEE_HEADROOM_SOL, maxAmount, solToKeep } from '../engine/maxAmount';
import { HowItWorksSheet } from './Sheets';
import { moneyDown } from '../format';
import { NO_ROUTE } from '../engine/live/engine';
import { feePct, oddsText } from '../format';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const tok = (mint: string, symbol: string): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });
const USDC = tok(USDC_MINT, 'USDC');
const SOL = tok('So11111111111111111111111111111111111111112', 'SOL');
const JUP = tok('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP');
const U = 1_000_000n;

/** Fade's limits at a 10,000 USDC vault, base tier (docs/architecture.md §4 "The cost's bounds"). */
const LIMITS: EntryLimits = {
  marginBps: 300n,
  protocolShareBps: 200n,
  minCost: 500_000n,
  maxCost: { tenth: 4_297_050n, quarter: 2_081_598n, half: 1_019_991n, full: 504_948n },
};
const quoteOf = (usd: number, limits = LIMITS): Quote => ({
  pay: USDC,
  receive: SOL,
  inAmount: usd,
  outAmount: usd / 200,
  outUsd: usd,
  minOut: usd / 201,
  slippageBps: 50,
  priceImpactPct: 0.01,
  networkFeeSol: 0.00002,
  usd,
  rate: 1 / 200,
  route: 'Raydium',
  value: BigInt(usd) * U,
  limits,
  refusal: null,
});

const render = (o: {
  quote?: Quote | null;
  notice?: Notice | null;
  error?: Notice | null;
  retrying?: boolean;
  shape?: ShapeId;
  pay?: Token;
  receive?: Token;
  amount?: string;
  connected?: boolean;
  balances?: Balances | null;
  balancesFresh?: boolean;
  balancesFailed?: boolean;
  shapePicked?: boolean;
  quoteOwned?: boolean;
}) => {
  const quote = o.quote ?? null;
  const shape = o.shape ?? 'quarter';
  const html = renderToStaticMarkup(
    <SwapScreen
      connected={o.connected ?? true}
      pay={o.pay ?? USDC}
      receive={o.receive ?? SOL}
      amount={o.amount ?? String(quote?.inAmount ?? 100)}
      quote={quote}
      quoteOwned={o.quoteOwned ?? true}
      quoteNotice={o.notice ?? null}
      retrying={o.retrying ?? false}
      balances={o.balances === undefined ? { [USDC_MINT]: 100_000 } : o.balances}
      balancesFresh={o.balancesFresh ?? true}
      balancesFailed={o.balancesFailed ?? false}
      onRetryBalances={() => {}}
      shape={shape}
      shapePicked={o.shapePicked ?? true}
      plan={quote ? planEntry(quote.value, shape, quote.limits) : null}
      usdcMint={USDC_MINT}
      phase={null}
      error={o.error ?? null}
      onAmount={() => {}}
      onFillMinimum={() => {}}
      onMax={() => {}}
      onOpenPay={() => {}}
      onOpenReceive={() => {}}
      onFlip={() => {}}
      onShape={() => {}}
      onFitShape={() => {}}
      onHowItWorks={() => {}}
      onConnect={() => {}}
      onSwap={() => {}}
      onRetry={() => {}}
      onUseUsdc={() => {}}
    />,
  );
  const button = /<button class="main-button"( disabled="")?>(?:<span[^>]*><\/span>)?([^<]*)<\/button>/.exec(html);
  // the share buttons, each with whether it reads as selected and whether it is capped
  const shares = [...html.matchAll(/<button type="button" class="shape( capped)?" aria-pressed="(true|false)"[^>]*aria-label="([^"]*)"/g)].map((m) => ({ label: m[3], pressed: m[2] === 'true', capped: !!m[1] }));
  // the text as read, entities decoded the way the page shows them
  const text = html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  return { html, text, shares, button: button ? { label: button[2], enabled: !button[1] } : null };
};
const has = (text: string, copy: string) => expect(text.replace(/’/g, "'")).toContain(copy.replace(/’/g, "'"));

describe('the swap screen in each M6 state', () => {
  it('1. kill switch: the message, and no swap button at all', () => {
    const r = render({ notice: noticeOf(new SwapRefused(SWAP_PAUSED, 'paused'), QUOTE_FAILED) });
    has(r.text, SWAP_PAUSED);
    expect(r.button).toBeNull();
    expect(r.html).not.toMatch(/Try again|Trying again/);
    // from the build's 503 too
    expect(render({ notice: noticeOf(apiRefusal(new ApiError(503, 'paused')), QUOTE_FAILED) }).button).toBeNull();
  });

  it('2. busy: retried with a backoff, then the buyer’s own "Try again"', () => {
    const busy = noticeOf(apiRefusal(new ApiError(429, 'busy', 5)), QUOTE_FAILED);
    const waiting = render({ notice: busy, retrying: true });
    has(waiting.text, BUSY);
    has(waiting.text, RETRYING);
    expect(waiting.button).toEqual({ label: 'Trying again…', enabled: false });
    const spent = render({ notice: busy, retrying: false });
    has(spent.text, RETRY_LATER);
    expect(spent.button).toEqual({ label: 'Try again', enabled: true });
    // a swap refused as busy says so, and is never retried without the buyer
    const after = render({ quote: quoteOf(100), error: busy });
    has(after.text, `${BUSY} ${SWAP_AGAIN_SOON}`);
    expect(after.button).toEqual({ label: 'Swap', enabled: true });
  });

  it('3. ShareAccountMismatch and Fade’s other refusals: the plain explanation under a swap button', () => {
    const r = render({ quote: quoteOf(100), error: noticeOf(new SwapRefused(fadeRefusal(6027)), QUOTE_FAILED) });
    has(r.text, SHARE_ACCOUNT_MISMATCH);
    expect(r.button).toEqual({ label: 'Swap', enabled: true });
  });

  it('4. partial coverage: never blocked by the caps, the shape adjusted and, when the buyer picked it, said', () => {
    // 100 % back fits up to 50.49 USD: a 100 USD swap takes the largest smaller share that fits, 50 % back
    const shape = render({ quote: quoteOf(100), shape: 'full', shapePicked: true });
    has(shape.text, '100% back is limited to swaps up to 50.49 USD right now, so this one uses 50% back.');
    expect(shape.button).toEqual({ label: 'Swap', enabled: true });
    // the share highlighted is the one the swap uses, never the one remembered; the capped one keeps its odds and says its cap
    expect(shape.shares.find((s) => s.pressed)?.label).toMatch(/^50% back, 1 in [\d.]+$/);
    const full = shape.shares.find((s) => s.label.startsWith('100% back'))!;
    expect(full).toMatchObject({ pressed: false, capped: true });
    expect(full.label).toMatch(/^100% back, 1 in [\d.]+, limited to swaps up to 50\.49 USD right now$/);
    expect(shape.html).not.toMatch(/up to [\d,]+ USD<\/span>/);
    // above every cap: the entry covers the first part at the share with the largest cap
    const partial = render({ quote: quoteOf(1_000), shape: 'quarter' });
    has(partial.text, 'Fade’s vault covers the first 429.71 USD of this swap.');
    expect(partial.text).not.toContain('limited to');
    expect(partial.button).toEqual({ label: 'Swap', enabled: true });
    expect(partial.shares.find((s) => s.pressed)?.label).toMatch(/^10% back, 1 in [\d.]+$/);
    expect(render({ quote: quoteOf(1_000), shape: 'full', shapePicked: false }).text).toContain('Fade’s vault covers the first 429.71 USD of this swap.');
    // no room even at the minimum cost: said, never "Swaps from 50 USD" for a 1,000 USD swap
    const noRoom = render({ quote: quoteOf(1_000, { ...LIMITS, maxCost: { tenth: 1n, quarter: 1n, half: 1n, full: 1n } }) });
    has(noRoom.text, NO_ROOM);
    has(noRoom.text, 'Why?');
    expect(noRoom.button).toEqual({ label: 'Try again later', enabled: false });
  });

  it('4b. a share capped under the smallest swap offers no "swap up to it instead": it is not available, here and in How rewards work', () => {
    // min_cost 0.05 USDC (swaps from 5 USD), 100 % back up to 1.77 USD and 50 % up to 3.5714 USD: no amount takes either
    const limits: EntryLimits = { ...LIMITS, minCost: 50_000n, maxCost: { tenth: 4_297_050n, quarter: 2_081_598n, half: 35_714n, full: 17_700n } };
    const r = render({ quote: quoteOf(5, limits), shape: 'quarter' });
    for (const label of ['100% back', '50% back']) {
      const share = r.shares.find((s) => s.label.startsWith(label))!;
      expect(share).toMatchObject({ pressed: false, capped: true });
      expect(share.label).toMatch(new RegExp(`^${label}, 1 in [\\d.,]+, not available right now$`));
    }
    expect(r.html).not.toMatch(/limited to swaps up to (1\.77|3\.57)/);
    expect(closedNote('50% back', 3.5714)).toBe('50% back isn’t available right now: it covers swaps up to 3.57 USD, under the smallest swap. The limit grows with Fade’s vault.');
    // How rewards work: no cap above the limit (3.57, never "4 USD"), and a closed share said so
    const sheet = renderToStaticMarkup(<HowItWorksSheet usd={5} plan={planEntry(5n * U, 'quarter', limits)} proofUrl={null} onClose={() => {}} />);
    expect(sheet).toContain('Not available right now');
    expect(sheet).not.toMatch(/swaps up to (2|4) USD/);
    const open = renderToStaticMarkup(<HowItWorksSheet usd={100} plan={planEntry(100n * U, 'quarter', { ...LIMITS, maxCost: { ...LIMITS.maxCost, half: 999_999n } })} proofUrl={null} onClose={() => {}} />);
    // 99.9999 USD: rounded down to the cent, never up to 100.00
    expect(open).toContain('swaps up to 99.99 USD');
    expect(moneyDown(3.576)).toBe('3.57');
    expect(moneyDown(50.49)).toBe('50.49');
  });

  it('4a. a default share the swap is too large for gives way silently: the share used highlighted, no note, never an error', () => {
    for (const quote of [quoteOf(100), quoteOf(60)]) {
      const r = render({ quote, shape: 'full', shapePicked: false });
      expect(r.text).not.toContain('limited to swaps');
      expect(r.html).not.toContain('warn');
      expect(r.shares.find((s) => s.pressed)?.label).toMatch(/^50% back, 1 in [\d.]+$/);
      expect(r.button).toEqual({ label: 'Swap', enabled: true });
    }
    // the capped share still opens its sheet, an option never a blocker
    expect(render({ quote: quoteOf(100), shape: 'full', shapePicked: false }).shares.find((s) => s.label.startsWith('100% back'))).toMatchObject({ capped: true, pressed: false });
  });

  it('4b. under the minimum: not an error, its figure and one tap to it, and no cap shown on any share', () => {
    const r = render({ quote: quoteOf(10, { ...LIMITS, minCost: 5_000_000n }) });
    has(r.text, 'Swaps start at 500.00 USD.');
    has(r.text, 'Use 500.00 USD');
    expect(r.html).toContain('<p class="reward-note muted">Swaps start at 500.00 USD.</p>');
    expect(r.html).not.toContain('warn');
    expect(r.button).toEqual({ label: 'Minimum 500.00 USD', enabled: false });
    expect(r.shares.some((s) => s.capped)).toBe(false);
  });

  it('4c. under the minimum paying SOL: the threshold of that direction, valued on the minimum received', () => {
    // 1 USD of SOL to USDC valued at its minimum received, 0.994 USDC, under 1 USD: about 1.006 USD of SOL is needed
    const sol = { ...SOL, decimals: 9, displayDecimals: 4, usdPrice: 200 };
    const q: Quote = { ...quoteOf(1, { ...LIMITS, minCost: 10_000n }), pay: sol, receive: USDC, inAmount: 0.005, value: 994_000n, usd: 0.994 };
    const r = render({ quote: q, pay: sol, receive: USDC, amount: '0.005' });
    has(r.text, 'Swaps start at 1.01 USD.');
    has(r.text, 'Use 1.01 USD');
  });

  it('4d. under the minimum, a dust amount of a token with no price quoted at no value: the minimum said, no tap that could fill a wrong amount', () => {
    const bare = { ...JUP, decimals: 6, usdPrice: null };
    const q: Quote = { ...quoteOf(1, { ...LIMITS, minCost: 10_000n }), pay: bare, receive: USDC, inAmount: 0.000001, value: 0n, usd: 0 };
    const r = render({ quote: q, pay: bare, receive: USDC, amount: '0.000001' });
    has(r.text, 'Swaps start at 1.01 USD.');
    expect(r.text).not.toContain('Use 1.01 USD');
    expect(r.html).not.toContain('warn');
  });

  it('5. a token the swap cannot move: one line with its "Why?", USDC on its side in one tap, and a way to choose another token', () => {
    const thin = { ...JUP, eligible: false, unsupported: 'transferHook' as const };
    const r = render({ pay: SOL, receive: thin, notice: noticeOf(unsupportedRefusal(thin, 'receive'), QUOTE_FAILED) });
    has(r.text, 'JUP isn’t supported on Fade Swap.');
    expect(r.html).toMatch(/<button type="button" class="notice-row warn" aria-haspopup="dialog">/);
    has(r.text, 'Why?');
    has(r.text, 'Receive USDC instead');
    expect(r.button).toEqual({ label: 'Choose another token', enabled: true });
    const paying = render({ pay: thin, receive: SOL, notice: noticeOf(unsupportedRefusal(thin, 'pay'), QUOTE_FAILED) });
    has(paying.text, 'Pay with USDC instead');
    // the other side USDC already: no "USDC instead", only another token
    const fromUsdc = render({ pay: USDC, receive: thin, notice: noticeOf(unsupportedRefusal(thin, 'receive'), QUOTE_FAILED) });
    expect(fromUsdc.text).not.toContain('USDC instead');
    expect(fromUsdc.button).toEqual({ label: 'Choose another token', enabled: true });
    // no route and an unchecked price: their line opens a "Why?" too, the swap button stays off
    const noRoute = render({ notice: noticeOf(new SwapRefused(NO_ROUTE, 'refused', null, { kind: 'noRoute' }), QUOTE_FAILED) });
    has(noRoute.text, 'No route for this pair at this amount.');
    has(noRoute.text, 'Why?');
    expect(noRoute.button).toEqual({ label: 'Swap unavailable', enabled: false });
    // a wallet that cannot sign the two routes, refused at the swap: the error line opens its "Why?"
    const v0 = render({ quote: quoteOf(100), error: noticeOf(new SwapRefused(NO_USDC_CONVERSION, 'refused', null, { kind: 'noUsdcConversion' }), QUOTE_FAILED) });
    has(v0.text, NO_USDC_CONVERSION);
    has(v0.text, 'Why?');
  });

  it('6. the engine’s and the wallet’s refusals: one readable message each', () => {
    const r = render({ quote: quoteOf(100), error: noticeOf(new SwapRefused(walletRefusal(new Error('Transaction requires additional signers'))), QUOTE_FAILED) });
    has(r.text, TWO_SIGNERS);
    expect(r.text).not.toMatch(/additional signers/);
    // no check's code to show: no "Details" under the error
    expect(r.html).not.toContain('error-details');
  });

  it('6a. the wallet’s bytes refused: the plain sentence first, the check’s code only behind a closed "Details"', () => {
    const r = render({ quote: quoteOf(100), error: noticeOf(signedRefusal('message-changed'), QUOTE_FAILED) });
    has(r.text, WALLET_CHANGED);
    // the alert holds the sentence alone; the code sits in a closed <details> after it
    const alert = /<div class="error-line" role="alert">([^<]*)<\/div>/.exec(r.html);
    expect(alert?.[1]?.replace(/&#x27;/g, "'")).toBe(WALLET_CHANGED);
    expect(r.html).toMatch(/<\/div><details class="error-details"><summary>Details<\/summary><span class="error-code">Code: message-changed<\/span><\/details>/);
    expect(r.html).not.toMatch(/<details class="error-details" open/);
    const unchecked = render({ quote: quoteOf(100), error: noticeOf(signedRefusal('buyer-signature-invalid'), QUOTE_FAILED) });
    has(unchecked.text, WALLET_UNCHECKED);
    expect(unchecked.html).toContain('<span class="error-code">Code: buyer-signature-invalid</span>');
  });

  it('7. a network or RPC outage: the message, retried like busy', () => {
    const offline = noticeOf(busyOrOffline(new TypeError('Failed to fetch'), null), QUOTE_FAILED);
    const r = render({ notice: offline, retrying: true });
    has(r.text, OFFLINE);
    has(r.text, RETRYING);
    expect(r.button).toEqual({ label: 'Trying again…', enabled: false });
  });
});

describe('the SOL the swap needs, with the quote', () => {
  it('shows the estimate when the engine counted it, in the words of the refusal', () => {
    const { text } = render({ quote: { ...quoteOf(10), solNeededSol: 0.013 } });
    expect(text).toContain('SOL needed ≈ 0.013 SOL');
    expect(text).not.toContain('for the accounts it opens');
  });

  it('shows no such line when it is not known', () => {
    expect(render({ quote: quoteOf(10) }).text).not.toContain('SOL needed');
    expect(render({ quote: { ...quoteOf(10), solNeededSol: null } }).text).not.toContain('SOL needed');
  });
});

describe('the balance line of the side paid with, on every width', () => {
  it('known: the balance with its symbol, and MAX when there is something to fill', () => {
    const { html, text } = render({ quote: quoteOf(10), balances: { [USDC_MINT]: 250 } });
    expect(text).toContain('Balance 250.00 USDC');
    expect(html).toContain('class="max-button"');
    expect(render({ quote: quoteOf(10), balances: { [USDC_MINT]: 0 } }).html).not.toContain('class="max-button"');
  });

  it('not read yet: "Balance …", no MAX, and never a "Not enough" from a balance no one read', () => {
    const r = render({ quote: quoteOf(100), balances: null });
    expect(r.text).toContain('Balance …');
    expect(r.html).not.toContain('class="max-button"');
    expect(r.button).toEqual({ label: 'Swap', enabled: true });
    // a token found after the read: unknown, not 0
    const jup = render({ pay: JUP, quote: { ...quoteOf(10), pay: JUP }, balances: { [USDC_MINT]: 250 } });
    expect(jup.text).toContain('Balance …');
    expect(jup.text).not.toContain('Balance 0');
  });

  it('a failed read: said, with a retry', () => {
    const { text } = render({ quote: quoteOf(10), balances: null, balancesFailed: true });
    expect(text).toContain('Balance unavailable Retry');
  });

  it('kept from the last visit: shown at once as updating, no MAX to tap and no "Not enough" from it, until the read lands', () => {
    const kept = render({ quote: quoteOf(100), balances: { [USDC_MINT]: 50 }, balancesFresh: false });
    expect(kept.text).toContain('Balance 50.00 USDC');
    expect(kept.html).toContain('class="balance updating" aria-busy="true"');
    expect(kept.html).toContain('class="max-button" disabled=""');
    // 100 USDC asked of a balance of 50 read last time: not refused on it
    expect(kept.button).toEqual({ label: 'Swap', enabled: true });
    // the read landed: the balance as read, MAX, and the check
    const read = render({ quote: quoteOf(100), balances: { [USDC_MINT]: 50 }, balancesFresh: true });
    expect(read.html).toContain('class="balance"><span');
    expect(read.html).not.toContain('aria-busy');
    expect(read.html).toMatch(/class="max-button">/);
    expect(read.button).toEqual({ label: 'Not enough USDC', enabled: false });
    // the read failed: the kept figure is not shown as his balance
    const failed = render({ quote: quoteOf(100), balances: { [USDC_MINT]: 50 }, balancesFresh: false, balancesFailed: true });
    expect(failed.text).toContain('Balance unavailable Retry');
    expect(failed.text).not.toContain('Balance 50.00');
  });

  it('a quote asked before this wallet connected: shown, with no swap on it until his own lands', () => {
    const r = render({ quote: quoteOf(100), quoteOwned: false });
    expect(r.text).toContain('Balance 100,000.00 USDC');
    expect(r.button).toEqual({ label: 'Swap', enabled: false });
    expect(render({ quote: quoteOf(100), quoteOwned: true }).button).toEqual({ label: 'Swap', enabled: true });
  });

  it('no wallet: a way to connect where the balance goes', () => {
    expect(render({ quote: quoteOf(10), connected: false, balances: null }).text).toContain('You pay Connect to see balance');
  });

  describe('kept from the last visit, on a pair without USDC (D-4): how the reward fee is paid', () => {
    // SOL to JUP for 100 USD: the entry paid from the USDC he holds, or by a conversion
    const noUsdc: Quote = { ...quoteOf(100), pay: SOL, receive: JUP, outAmount: 0.5, rate: 0.005, conversion: { inAmount: 0.00503, priceImpactPct: 0.01, route: 'Raydium' } };
    const plan = planEntry(noUsdc.value, 'quarter', noUsdc.limits);
    const cost = plan.ok ? usdc(plan.cost) : NaN;
    const kept: Balances = { [USDC_MINT]: 777, [SOL.mint]: 10 };
    const at = (balances: Balances, balancesFresh: boolean, balancesFailed: boolean) => {
      const r = render({ quote: noUsdc, pay: SOL, receive: JUP, balances, balancesFresh, balancesFailed });
      const row = /<span>Reward fee paid with<\/span><span([^>]*)>([^<]*)<\/span>/.exec(r.html);
      // what App asks the swap for: the same balances, the same rule
      return { ...r, paidWith: row?.[2], updating: /aria-busy="true"/.test(row?.[1] ?? ''), asked: entryPaidBy(usableBalances(balances, balancesFresh, balancesFailed), USDC_MINT, cost) };
    };

    it('once their read failed, they decide nothing: the balance unavailable, the fee paid by a conversion, as the swap asks it', () => {
      expect(cost).toBeLessThan(777);
      const failed = at(kept, false, true);
      expect(failed.text).toContain('Balance unavailable Retry');
      expect(failed.paidWith).toMatch(/^[\d.]+ SOL swapped to USDC$/);
      expect(failed.text).not.toContain('USDC in your wallet');
      expect(failed.asked).toBe('conversion');
      expect(failed.updating).toBe(false);
    });

    it('while their read is under way: the fee paid as they say, marked as updating, as the balance is', () => {
      const pending = at(kept, false, false);
      expect(pending.html).toContain('class="balance updating" aria-busy="true"');
      expect(pending.paidWith).toBe('USDC in your wallet');
      expect(pending.updating).toBe(true);
      expect(pending.asked).toBe('usdc');
      // read in this visit: as read, no mark, whatever a later read did
      for (const failed of [false, true]) {
        const read = at({ ...kept, [USDC_MINT]: 0 }, true, failed);
        expect(read.paidWith).toMatch(/SOL swapped to USDC$/);
        expect(read.updating).toBe(false);
        expect(read.asked).toBe('conversion');
      }
    });

    it('the token list: the kept balances marked as updating while read again, none once that read failed', () => {
      const sheet = (balances: Balances | null, balancesUpdating: boolean) =>
        renderToStaticMarkup(<TokenSheet title="You pay" popular={[USDC, SOL, JUP]} popularError={false} selected={SOL.mint} usdcMint={USDC_MINT} balances={balances} balancesUpdating={balancesUpdating} onPick={() => {}} onClose={() => {}} />);
      expect(sheet(usableBalances(kept, false, false), true)).toContain('<span class="row-held updating" aria-busy="true" title="Updating"><span class="held">777</span>');
      expect(sheet(usableBalances(kept, true, false), false)).toContain('<span class="row-held"><span class="held">777</span>');
      expect(sheet(usableBalances(kept, false, true), false)).not.toContain('777');
    });
  });

  it('a long balance in short, a long amount in smaller type', () => {
    expect(balanceText(1_234_567_890.12, 2)).toBe('1.2B');
    expect(balanceText(12_345.123456, 6)).toBe('12,345.12');
    expect(balanceText(12.345678, 6)).toBe('12.345678');
    expect(amountSize('100')).toBe('');
    expect(amountSize('1234567.12')).toBe(' amount-long');
    expect(amountSize('1234567890.12345')).toBe(' amount-xlong');
  });

  it('a rate that would round to nothing reads the other way round', () => {
    const cheap = { ...JUP, symbol: 'BONK', displayDecimals: 6 };
    expect(rateText(0.00000002, cheap, SOL)).toBe('1 SOL ≈ 50,000,000.0000 BONK');
    expect(rateText(0.5, USDC, SOL)).toBe('1 USDC ≈ 0.50 SOL');
  });
});

describe('no amount typed', () => {
  it('starts empty under "0.0": no quote, no odds, no reward fee, the shares still there to pick', () => {
    const r = render({ quote: null, amount: '' });
    expect(r.html).toContain('placeholder="0.0"');
    expect(r.html).toContain('value=""');
    expect(r.text).toContain('Enter an amount to see your reward.');
    expect(r.shares.map((s) => s.label)).toEqual(['10% back', '25% back', '50% back', '100% back']);
    expect(r.html).not.toContain('shape-odds');
    expect(r.text).not.toMatch(/1 in \d|Reward fee|Reward entry/);
    expect(r.button).toEqual({ label: 'Enter an amount', enabled: false });
    expect(r.html).not.toMatch(/<button type="button" class="shape[^"]*"[^>]* disabled/);
  });

  it('an amount brings the odds and the reward fee, its label "Reward fee" in the summary and the details', () => {
    const r = render({ quote: quoteOf(100) });
    expect(r.shares.every((s) => /, 1 in [\d.]+/.test(s.label))).toBe(true);
    has(r.text, 'Reward fee 1.00 USDC');
    has(r.text, 'Reward fee 1.00 USDC (1%)');
    expect(r.html).toContain('aria-label="About the reward fee"');
    expect(r.text).not.toContain('Reward entry');
    // still pricing: the 1 % before its figure, and no odds before the buyer's own (a placeholder each)
    const pricing = render({ quote: null, amount: '50' });
    has(pricing.text, 'Reward fee 1%');
    expect(pricing.shares.map((s) => s.label)).toEqual(['10% back', '25% back', '50% back', '100% back']);
    expect(pricing.text).not.toMatch(/1 in \d/);
    expect(pricing.html.match(/shape-odds skeleton-bar/g)).toHaveLength(4);
  });

  it('a balance short of the swap and its fee says the reward fee', () => {
    expect(render({ quote: quoteOf(100), balances: { [USDC_MINT]: 100.5 } }).button).toEqual({ label: 'Not enough USDC (incl. 1% reward fee)', enabled: false });
  });

  it('rounded down, never up: it never reads more than the wallet holds', () => {
    // the founder's balance read 239.76, more than held, and typing 239.76 said "Not enough"
    expect(balanceText(239.757056, 2)).toBe('239.75');
    expect(balanceText(1.81999, 4)).toBe('1.8199');
    expect(balanceText(12_345.129, 6)).toBe('12,345.12');
    expect(balanceText(1_299_999.99, 2)).toBe('1.2M');
    expect(balanceText(999_999_999, 2)).toBe('999M');
    expect(render({ quote: quoteOf(10), balances: { [USDC_MINT]: 239.757056 } }).text).toContain('Balance 239.75 USDC');
  });

  it('paying USDC, the line under the amount says the reward fee on top and the total, which MAX fits in the balance', () => {
    // MAX from 239.757056 USDC: a 237.38 USDC swap, its fee 2.3738 USDC, 239.7538 USDC in all
    const quote: Quote = { ...quoteOf(237), inAmount: 237.38, usd: 237.38, value: 237_380_000n };
    const r = render({ quote, amount: '237.38', balances: { [USDC_MINT]: 239.757056 } });
    expect(r.text).toContain('+ 2.3738 USDC reward fee · 239.7538 USDC in total');
    expect(r.text).not.toContain('≈ $237.38');
    expect(r.button).toEqual({ label: 'Swap', enabled: true });
    expect(feeOnTopText(100, 1)).toBe('+ 1.00 USDC reward fee · 101.00 USDC in total');
    // a half-cent fee is shown as it is, never rounded up: the amount, the fee and the total add up
    expect(feeOnTopText(237.5, 2.375)).toBe('+ 2.375 USDC reward fee · 239.875 USDC in total');
    expect(feeOnTopText(1.5, 0.015)).toBe('+ 0.015 USDC reward fee · 1.515 USDC in total');
    const half: Quote = { ...quoteOf(237), inAmount: 237.5, usd: 237.5, value: 237_500_000n };
    const shown = render({ quote: half, amount: '237.50' }).text;
    expect(shown).toContain('+ 2.375 USDC reward fee · 239.875 USDC in total');
    expect(shown).toContain('Reward fee 2.375 USDC');
    expect(shown).not.toContain('2.38');
    // every cent amount from 1.00 to 999.99: amount + fee shown = total shown, to the base unit
    const parse = (t: string) => BigInt(Math.round(Number(t.replace(/,/g, '')) * 1e6));
    for (let cents = 100; cents < 100_000; cents += 7) {
      const amount = cents / 100;
      const fee = Math.floor(cents * 100) / 1e6;
      const [, feeShown, totalShown] = /^\+ ([\d.,]+) USDC reward fee · ([\d.,]+) USDC in total$/.exec(feeOnTopText(amount, fee))!;
      expect(parse(String(amount)) + parse(feeShown!)).toBe(parse(totalShown!));
    }
    // under the minimum, no entry: no fee to add, the value as before
    expect(render({ quote: { ...quoteOf(1), inAmount: 0.5, usd: 0.5, value: 500_000n }, amount: '0.5' }).text).not.toContain('reward fee ·');
  });

  it('paying SOL, an amount that leaves less than the SOL needed and the wallet fee bound is short of SOL', () => {
    const solQuote = (amount: number): Quote => ({ ...quoteOf(100), pay: SOL, receive: USDC, inAmount: amount, solNeededSol: 0.014 });
    const balances = { [USDC_MINT]: 0, [SOL.mint]: 1.82 };
    // MAX: 1.8032, what the swap needs and the wallet's fee bound left
    expect(render({ pay: SOL, receive: USDC, quote: solQuote(1.8032), amount: '1.8032', balances }).button).toEqual({ label: 'Swap', enabled: true });
    expect(1.82 - 1.8032).toBeGreaterThanOrEqual(solToKeep(0.014) - 1e-9);
    // near the balance: the network would refuse it once the wallet raised its fee
    expect(render({ pay: SOL, receive: USDC, quote: solQuote(1.81), amount: '1.81', balances }).button).toEqual({ label: 'Not enough SOL (incl. SOL needed)', enabled: false });
    expect(render({ pay: SOL, receive: USDC, quote: solQuote(1.83), amount: '1.83', balances }).button).toEqual({ label: 'Not enough SOL', enabled: false });
  });

  it('paying SOL, the wallet fee bound the check keeps is on the screen, and a shortfall it alone causes is named after it', () => {
    const solQuote = (amount: number): Quote => ({ ...quoteOf(100), pay: SOL, receive: USDC, inAmount: amount, solNeededSol: 0.014 });
    const balances = { [USDC_MINT]: 0, [SOL.mint]: 1.82 };
    // 1.805 + 0.014 SOL needed fits 1.82; with the wallet fee bound (0.0028) it does not
    const r = render({ pay: SOL, receive: USDC, quote: solQuote(1.805), amount: '1.805', balances });
    expect(r.button).toEqual({ label: 'Not enough SOL (incl. wallet fee)', enabled: false });
    expect(r.text).toContain('SOL needed ≈ 0.014 SOL');
    expect(r.text).toContain(`Wallet fee, at most ${WALLET_FEE_HEADROOM_SOL} SOL`);
    expect(WALLET_FEE_HEADROOM_SOL).toBe(0.0028);
    // paying USDC the wallet's fee is not taken from the token paid with: no such line
    expect(render({ quote: { ...quoteOf(100), solNeededSol: 0.014 } }).text).not.toContain('Wallet fee');
    expect(notEnoughText('SOL', 'solNeeded')).toBe('Not enough SOL (incl. SOL needed)');
    expect(notEnoughText('SOL', 'fee')).toBe('Not enough SOL (incl. 1% reward fee)');
  });

  it('paying SOL to a token with no USDC side, a shortfall the conversion causes is named after the reward fee, not the SOL needed', () => {
    const noUsdc: Quote = { ...quoteOf(100), pay: SOL, receive: JUP, inAmount: 1.8, solNeededSol: 0.014, conversion: { inAmount: 0.1, priceImpactPct: 0.01, route: 'Raydium' } };
    const r = render({ pay: SOL, receive: JUP, quote: noUsdc, amount: '1.8', balances: { [USDC_MINT]: 0, [SOL.mint]: 1.82 } });
    expect(r.button).toEqual({ label: 'Not enough SOL (incl. 1% reward fee)', enabled: false });
  });

  it('paying USDC, MAX at a balance its swap and fee fit to the unit is a swap the screen offers, never "Not enough"', () => {
    // 50.03 + 0.5003 is a hair over 50.5303 in floats: the check counts base units
    expect(0.5003 + 50.03 > 50.5303).toBe(true);
    expect(shortfall({ decimals: 6, balance: 50.5303, qty: 50.03, fee: 500_300n, solNeeded: null })).toBeNull();
    const at = (balance: number) => {
      const max = maxAmount({ pay: USDC, receiveMint: SOL.mint, usdcMint: USDC_MINT, solMint: SOL.mint, balance, usdcHeld: balance });
      const units = BigInt(Math.round(max * 1e6));
      const quote: Quote = { ...quoteOf(100), inAmount: max, usd: max, value: units };
      return { max, button: render({ quote, amount: String(max), balances: { [USDC_MINT]: balance } }).button };
    };
    expect(at(50.5303)).toEqual({ max: 50.03, button: { label: 'Swap', enabled: true } });
    expect(at(50.5909)).toEqual({ max: 50.09, button: { label: 'Swap', enabled: true } });
    expect(at(50.702)).toEqual({ max: 50.2, button: { label: 'Swap', enabled: true } });
    // exact-fit balances (a cent amount and its fee) from 50 to 2,000 USDC: MAX always fits, by the
    // screen's own check and reward fee (entryPlan `costOfValue`); the screen itself is rendered at
    // one in 40 of them, so the sweep stays well inside the test timeout on a loaded machine
    for (let i = 0, cents = 5_000; cents < 200_000; i++, cents += 97) {
      const balance = Number(BigInt(cents) * 10_000n + BigInt(cents) * 100n) / 1e6;
      const max = maxAmount({ pay: USDC, receiveMint: SOL.mint, usdcMint: USDC_MINT, solMint: SOL.mint, balance, usdcHeld: balance });
      const units = BigInt(Math.round(max * 1e6));
      expect(shortfall({ decimals: 6, balance, qty: max, fee: costOfValue(units), solNeeded: null })).toBeNull();
      if (i % 40 === 0) expect(at(balance).button).toEqual({ label: 'Swap', enabled: true });
    }
  });
});

describe('odds as read', () => {
  it('"1 in N" to a tenth below 1,000, no ".0", a whole number with its comma from 1,000', () => {
    expect([10.4, 100, 51.6, 999.5, 1_000, 1_037].map(oddsText)).toEqual(['10.4', '100', '51.6', '999.5', '1,000', '1,037']);
  });
});

describe('a token with a transfer fee (Token-2022 phase 2): one "Token fee" line, a note from 1 %, the fee in "Not enough"', () => {
  const OPENAI = { ...tok('PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF', 'OPENAI'), decimals: 9, displayDecimals: 4 };
  const MASK = { ...tok('6MQpbiTC2YcogidTmKqMLK82qvE9z5QEm7EP3AEDpump', 'MASK'), decimals: 6 };

  it('the row and the note, in words', () => {
    expect(feePct(100)).toBe('1%');
    expect(feePct(25)).toBe('0.25%');
    const pay = { transferFee: { pay: { bps: 100, max: 2n ** 64n - 1n, maxAmount: 1.8e10, amount: 0.1 } } };
    expect(tokenFeeText(pay, OPENAI, USDC)).toBe('0.1000 OPENAI (1%)');
    expect(tokenFeeNote(pay, OPENAI, USDC)).toBe('OPENAI charges a 1% fee on each transfer, taken by the token itself, not by Fade.');
    // under 1 %: the row, no note
    const low = { transferFee: { receive: { bps: 25, amount: 0.5 } } };
    expect(tokenFeeText(low, USDC, MASK)).toBe('0.50 MASK (0.25%)');
    expect(tokenFeeNote(low, USDC, MASK)).toBeNull();
    // a fee config at 0 (PYUSD) or none: nothing
    expect(tokenFeeText({ transferFee: { receive: { bps: 0, amount: 0 } } }, USDC, MASK)).toBeNull();
    expect(tokenFeeText({}, USDC, MASK)).toBeNull();
    for (const t of [tokenFeeText(pay, OPENAI, USDC)!, tokenFeeNote(pay, OPENAI, USDC)!]) expect(t).not.toMatch(/\u2014/);
  });

  it('on the screen: the row in Transaction details, the note under the reward', () => {
    const quote: Quote = { ...quoteOf(100), receive: OPENAI, transferFee: { receive: { bps: 100, amount: 0.0505 } } };
    const r = render({ receive: OPENAI, quote });
    expect(r.text).toContain('Token fee 0.0505 OPENAI (1%)');
    expect(r.text).toContain('OPENAI charges a 1% fee on each transfer');
    const plain = render({ quote: quoteOf(100) });
    expect(plain.text).not.toContain('Token fee');
  });

  it('the token picker says a token’s fee before it is picked', () => {
    const summary = { names: ['transferFeeConfig'], hookProgram: null, transferFeeBps: 100, transferFeeNextBps: null, paused: false, defaultFrozen: false, permanentDelegate: false, uiMultiplier: 1, refusal: null };
    const withFee = { ...OPENAI, extensions: summary };
    const html = renderToStaticMarkup(<TokenSheet title="You pay" popular={[USDC, withFee]} popularError={false} selected={USDC.mint} usdcMint={USDC_MINT} balances={null} balancesUpdating={false} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain('<span class="row-fee"> · 1% fee</span>');
    const none = renderToStaticMarkup(<TokenSheet title="You pay" popular={[USDC, { ...withFee, extensions: { ...summary, transferFeeBps: 0 } }]} popularError={false} selected={USDC.mint} usdcMint={USDC_MINT} balances={null} balancesUpdating={false} onPick={() => {}} onClose={() => {}} />);
    expect(none).not.toContain('row-fee');
  });

  it('paying a fee token, the fee on top of the amount can be what passes the balance', () => {
    expect(shortfall({ decimals: 9, balance: 10, qty: 10, tokenFee: 0.1, fee: 0, solNeeded: null })).toBe('tokenFee');
    expect(shortfall({ decimals: 9, balance: 10.11, qty: 10, tokenFee: 0.1, fee: 0, solNeeded: null })).toBeNull();
    expect(shortfall({ decimals: 9, balance: 9, qty: 10, tokenFee: 0.1, fee: 0, solNeeded: null })).toBe('amount');
    expect(notEnoughText('OPENAI', 'tokenFee')).toBe('Not enough OPENAI (incl. token fee)');
    const quote: Quote = { ...quoteOf(100), pay: OPENAI, receive: USDC, inAmount: 10, transferFee: { pay: { bps: 100, max: 2n ** 64n - 1n, maxAmount: 1.8e10, amount: 0.1011 } } };
    const r = render({ pay: OPENAI, receive: USDC, quote, amount: '10', balances: { [OPENAI.mint]: 10, [USDC_MINT]: 1_000 } });
    expect(r.button).toEqual({ label: 'Not enough OPENAI (incl. token fee)', enabled: false });
  });
  it('no USDC side, the entry paid by converting part of a fee token: the fee counts that part too (one move carries both)', () => {
    const fee = (amount: number, maxAmount = 1.8e10) => ({ pay: { bps: 500, max: 2n ** 64n - 1n, maxAmount, amount } });
    // the quote's fee on the amount alone; the conversion's part grossed up at the same rate; one cap for the move
    expect(payTokenFeeOf({ transferFee: fee(10 * (500 / 9_500)) }, null)).toBeCloseTo(10 * (500 / 9_500), 12);
    expect(payTokenFeeOf({ transferFee: fee(10 * (500 / 9_500)) }, 1)).toBeCloseTo(11 * (500 / 9_500), 12);
    expect(payTokenFeeOf({ transferFee: fee(0.5, 0.52) }, 1)).toBe(0.52);
    expect(payTokenFeeOf({ transferFee: { pay: { bps: 0, max: 0n, maxAmount: 0, amount: 0 } } }, 1)).toBe(0);
    expect(payTokenFeeOf(null, 1)).toBe(0);
    const quote: Quote = {
      ...quoteOf(100),
      pay: OPENAI,
      receive: MASK,
      inAmount: 10,
      conversion: { inAmount: 1, priceImpactPct: 0.01, route: 'Raydium' },
      transferFee: fee(10 * (500 / 9_500)),
    };
    // 10 + its fee 0.5263 + the 1 converted fits 11.55; the fee on the converted part (0.0526) does not
    const r = render({ pay: OPENAI, receive: MASK, quote, amount: '10', balances: { [OPENAI.mint]: 11.55, [USDC_MINT]: 0 } });
    expect(r.button).toEqual({ label: 'Not enough OPENAI (incl. 1% reward fee)', enabled: false });
    expect(r.text).toContain('Token fee 0.5789 OPENAI (5%)');
    expect(render({ pay: OPENAI, receive: MASK, quote, amount: '10', balances: { [OPENAI.mint]: 11.6, [USDC_MINT]: 0 } }).button).toEqual({ label: 'Swap', enabled: true });
  });
});

describe('a fee above 5 % and an issuer’s control (founders, 15 December 2026): the swap goes ahead, the screen says whose they are', () => {
  const OPENAI = { ...tok('PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF', 'OPENAI'), decimals: 9, displayDecimals: 4 };
  const PYUSD = tok('2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', 'PYUSD');
  const sheet = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node).replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

  it('the warning’s line: the fee in force above 5 %, or the one scheduled above it; none at 5 % or under', () => {
    expect(highFeeLine({ transferFee: { receive: { bps: 800, amount: 1 } } }, USDC, OPENAI)).toBe('OPENAI charges an 8% fee on every transfer, set by its issuer, not by Fade.');
    expect(highFeeLine({ transferFee: { receive: { bps: 100, amount: 1, nextBps: 1_200 } } }, USDC, OPENAI)).toBe('OPENAI’s fee on every transfer goes up to 12% soon, set by its issuer, not by Fade.');
    expect(highFeeLine({ transferFee: { receive: { bps: 500, amount: 1 } } }, USDC, OPENAI)).toBeNull();
    expect(highFeeLine({ transferFee: { receive: { bps: 100, amount: 1, nextBps: 500 } } }, USDC, OPENAI)).toBeNull();
    expect(highFeeLine({}, USDC, OPENAI)).toBeNull();
    // the light note keeps to the sides from 1 % to 5 %: never the same side twice
    const both = { transferFee: { pay: { bps: 300, max: 2n ** 64n - 1n, maxAmount: 1e9, amount: 0.3 }, receive: { bps: 900, amount: 1 } } };
    expect(highFeeLine(both, OPENAI, PYUSD)).toBe('PYUSD charges a 9% fee on every transfer, set by its issuer, not by Fade.');
    expect(tokenFeeNote(both, OPENAI, PYUSD)).toBe('OPENAI charges a 3% fee on each transfer, taken by the token itself, not by Fade.');
    expect(tokenFeeNote({ transferFee: { receive: { bps: 900, amount: 1 } } }, USDC, OPENAI)).toBeNull();
    expect(highFeeSides(both)).toEqual(['receive']);
    expect(highFee({ transferFee: { pay: { bps: 501, max: 1n, maxAmount: 1, amount: 0 } } }, 'pay')).toBe(true);
    // a rate above 5 % whose per-transfer cap keeps it under 5 % of this swap: the light note, the cap said, no warning
    const capped = { inAmount: 100, debit: 101, outAmount: 50, transferFee: { pay: { bps: 1_000, max: 1n, maxAmount: 1, amount: 1 }, receive: { bps: 1_000, maxAmount: 0.5, amount: 0.5 } } };
    expect(highFeeSides(capped)).toEqual([]);
    expect(highFeeLine(capped, OPENAI, PYUSD)).toBeNull();
    expect(tokenFeeNote(capped, OPENAI, PYUSD)).toBe('OPENAI charges a 10% fee on each transfer, at most 1.0000 OPENAI; PYUSD charges a 10% fee on each transfer, at most 0.50 PYUSD, taken by the token itself, not by Fade.');
    // the cap not binding: the warning
    expect(highFeeSides({ ...capped, debit: 111.11, transferFee: { pay: { ...capped.transferFee.pay, maxAmount: 1e9, amount: 11.11 }, receive: { bps: 1_000, amount: 5.55 } } })).toEqual(['pay', 'receive']);
    expect([100, 500, 800, 1_100, 1_800, 8_000, 1_000, 1_850, 150].map(aFee)).toEqual(['a 1% fee', 'a 5% fee', 'an 8% fee', 'an 11% fee', 'an 18% fee', 'an 80% fee', 'a 10% fee', 'an 18.50% fee', 'a 1.50% fee']);
  });

  it('selling a token with a high fee: “You pay” says what leaves the wallet with its fee, which the amount typed excludes (review of PR #82)', () => {
    const q = { inAmount: 100, debit: 108.6957, transferFee: { pay: { bps: 800, max: 2n ** 64n - 1n, maxAmount: 1e9, amount: 8.6957 } } };
    expect(leavesWallet(q, null, 8.6957)).toBeCloseTo(108.6957, 6);
    expect(payDebitText(q, OPENAI, leavesWallet(q, null, 8.6957))).toBe('108.6957 OPENAI leaves with its fee');
    // with the entry paid by converting part of the input: that part and its fee leave too
    expect(leavesWallet(q, 1.2, 8.8)).toBeCloseTo(110, 6);
    // only a fee scheduled high, or one from 1 % to 5 %: no amount said there
    const soon = { inAmount: 100, debit: 101.0101, transferFee: { pay: { bps: 100, max: 2n ** 64n - 1n, maxAmount: 1e9, amount: 1.0101, nextBps: 1_200 } } };
    expect(payDebitText(soon, OPENAI, 101.0101)).toBeNull();
    expect(highFeeLine(soon, OPENAI, USDC)).toBe('OPENAI’s fee on every transfer goes up to 12% soon, set by its issuer, not by Fade.');
    const r = render({ pay: OPENAI, receive: USDC, quote: { ...quoteOf(100), pay: OPENAI, receive: USDC, ...q }, amount: '100' });
    expect(r.html).toContain('<span class="pay-debit">108.6957 OPENAI leaves with its fee</span>');
    expect(r.text).toContain('OPENAI charges an 8% fee on every transfer, set by its issuer, not by Fade.');
    // "Warning" spoken first
    expect(r.html).toContain('<span class="sr-only">Warning: </span>');
  });

  it('on the screen: the amber line under the reward, the swap still offered; no light note beside it', () => {
    const quote: Quote = { ...quoteOf(100), receive: OPENAI, transferFee: { receive: { bps: 800, amount: 0.4 } } };
    const r = render({ receive: OPENAI, quote });
    expect(r.button).toEqual({ label: 'Swap', enabled: true });
    expect(r.html).toContain('class="fact-row high"');
    expect(r.text).toContain('OPENAI charges an 8% fee on every transfer, set by its issuer, not by Fade. Details');
    expect(r.text).not.toContain('taken by the token itself');
    expect(r.text).toContain('Token fee');
    // 1 % to 5 %: the light note as before, no warning
    const light = render({ receive: OPENAI, quote: { ...quote, transferFee: { receive: { bps: 300, amount: 0.15 } } } });
    expect(light.html).not.toContain('fact-row');
    expect(light.text).toContain('OPENAI charges a 3% fee on each transfer, taken by the token itself, not by Fade.');
    // a scheduled fee above 5 % warns while the one in force is 1 %
    const soon = render({ receive: OPENAI, quote: { ...quote, transferFee: { receive: { bps: 100, amount: 0.05, nextBps: 1_000 } } } });
    expect(soon.text).toContain('OPENAI’s fee on every transfer goes up to 10% soon');
    expect(soon.button).toEqual({ label: 'Swap', enabled: true });
  });

  it('the fee’s sheet: what it is, this token’s numbers, moving twice when sold, already after the fee when bought, changes, not Fade', () => {
    const sold = sheet(
      <TokenFeeSheet quote={{ inAmount: 10, transferFee: { pay: { bps: 800, max: 2n ** 64n - 1n, maxAmount: 1e9, amount: 0.8696, nextBps: 1_200 } } }} pay={OPENAI} receive={USDC} payFee={0.8696} onClose={() => {}} />,
    );
    expect(sold).toContain(TOKEN_FEE_TITLE);
    expect(sold).toContain(TOKEN_FEE_INTRO);
    expect(sold).toContain('Fee in force 8%');
    expect(sold).toContain('Scheduled by its issuer 12%');
    expect(sold).toContain('On this swap, on top 0.8696 OPENAI');
    expect(sold).toContain('Leaves your wallet 10.8696 OPENAI');
    // in tokens, of what leaves the wallet: 0.8696 into the swap, 0.80 into the market
    expect(sold).toContain('In all, moving twice about 1.6696 OPENAI');
    expect(sold).toContain(sellTwiceText(OPENAI, { total: 1.6696, leaves: 10.8696 }));
    expect(sold).toContain('from your wallet into the swap, then into the market. The fee applies each time: about 1.6696 OPENAI in all, of the 10.8696 OPENAI that leaves your wallet.');
    expect(sold).toContain('OPENAI’s issuer can change the fee at any time. A change takes effect within two epochs, a few days on Solana.');
    expect(sold).toContain(TOKEN_FEE_NOT_FADE);
    const bought = sheet(<TokenFeeSheet quote={{ transferFee: { receive: { bps: 800, amount: 0.4 } } }} pay={USDC} receive={OPENAI} onClose={() => {}} />);
    expect(bought).toContain('On this swap, already taken at least 0.4000 OPENAI');
    expect(bought).toContain('A route that moves OPENAI once more on the way pays the fee again there, also already counted, so the fee shown is the least taken.');
    expect(bought).toContain(buyAfterFeeText('OPENAI'));
    expect(bought).not.toContain('moving twice');
    expect(bought).not.toContain('Scheduled');
    // a low per-transfer cap: the total counts it, never the rate alone (8 % capped at 1 OPENAI on 100: about 2, not 15 %)
    const cappedFees = sellFees({ inAmount: 100, transferFee: { pay: { bps: 800, max: 1n, maxAmount: 1, amount: 1 } } }, null, 1);
    expect(cappedFees).toEqual({ first: 1, second: 1, total: 2, leaves: 101 });
    const capped = sheet(<TokenFeeSheet quote={{ inAmount: 100, transferFee: { pay: { bps: 800, max: 1n, maxAmount: 1, amount: 1 } } }} pay={OPENAI} receive={USDC} payFee={1} onClose={() => {}} />);
    expect(capped).toContain('In all, moving twice about 2.0000 OPENAI');
    // with a conversion: each move held to the cap on its own
    expect(sellFees({ inAmount: 100, transferFee: { pay: { bps: 800, max: 1n, maxAmount: 1, amount: 1 } } }, 1, 1)!.second).toBeCloseTo(1.08, 9);
    // a fee no one can change any more
    expect(tokenFeeChange('OPENAI', true)).toBe('No one can change OPENAI’s fee settings any more: the token has no fee authority.');
    const fixed = sheet(<TokenFeeSheet quote={{ transferFee: { receive: { bps: 800, amount: 0.4, fixed: true } } }} pay={USDC} receive={OPENAI} onClose={() => {}} />);
    expect(fixed).toContain(tokenFeeChange('OPENAI', true));
    expect(fixed).not.toContain('can change the fee at any time');
    for (const t of [sold, bought, capped, fixed]) {
      expect(t).not.toMatch(/—/);
      expect(t).not.toMatch(UNBACKED_CLAIMS);
    }
  });

  it('a received token whose issuer holds a permanent delegate: a quiet line and its sheet, a property of the token', () => {
    const quote: Quote = { ...quoteOf(100), receive: PYUSD, permanentDelegate: { pay: false, receive: true } };
    const r = render({ receive: PYUSD, quote });
    // a quiet tag in the receive card, its whole sentence its name
    expect(r.html).toContain(`class="issuer-tag" aria-haspopup="dialog" aria-label="${issuerControlLine('PYUSD')} Details"`);
    expect(issuerControlLine('PYUSD')).toBe('Issuer control: PYUSD’s issuer can move or burn PYUSD in any wallet.');
    expect(r.text).toContain('Issuer control');
    expect(r.button).toEqual({ label: 'Swap', enabled: true });
    // the pay side's alone: not said near the quote (he is selling it)
    expect(render({ pay: PYUSD, receive: USDC, quote: { ...quote, pay: PYUSD, receive: USDC, permanentDelegate: { pay: true, receive: false } } }).html).not.toContain('issuer-tag');
    const t = sheet(<IssuerControlSheet symbol="PYUSD" onClose={() => {}} />);
    expect(t).toContain(ISSUER_CONTROL_TITLE);
    for (const p of issuerControlText('PYUSD')) expect(t).toContain(p);
    expect(t).toContain('common for regulated assets, such as stablecoins and tokenized stocks');
    expect(t).toContain('It does not affect this swap');
    expect(t).not.toMatch(/—/);
  });

  it('a risky token on either side: a small tag in its card that opens its risks again, the swap still offered (D18)', () => {
    const sus = { ...JUP, symbol: 'SUS', flagged: true, verified: false };
    const thin = { ...JUP, liquidityUsd: 9_000 };
    const r = render({ quote: quoteOf(100), pay: USDC, receive: sus });
    expect(r.html).toContain('<button type="button" class="risk-chip high" aria-haspopup="dialog" aria-label="SUS: Flagged. See its risks">');
    expect(r.button).toEqual({ label: 'Swap', enabled: true });
    const paying = render({ quote: quoteOf(100), pay: thin, receive: SOL, balances: { [JUP.mint]: 1_000 } });
    expect(paying.html).toContain('class="card-sub card-sub-split"');
    expect(paying.html).toContain('aria-label="JUP: Low liquidity. See its risks"');
    expect(render({ quote: quoteOf(100) }).html).not.toContain('risk-chip');
  });

  it('the picker: amber “High fee” above 5 %, “soon” for one scheduled, the plain fee under it, and “Issuer control”', () => {
    expect(pickerFeeTag({ transferFeeBps: 800, transferFeeNextBps: null })).toEqual({ text: 'High fee 8%', high: true });
    expect(pickerFeeTag({ transferFeeBps: 100, transferFeeNextBps: 1_000 })).toEqual({ text: '1% fee, 10% soon', high: true });
    expect(pickerFeeTag({ transferFeeBps: 0, transferFeeNextBps: 1_000 })).toEqual({ text: '10% fee soon', high: true });
    expect(pickerFeeTag({ transferFeeBps: 100, transferFeeNextBps: 300 })).toEqual({ text: '1% fee', high: false });
    expect(pickerFeeTag({ transferFeeBps: 0, transferFeeNextBps: null })).toBeNull();
    expect(pickerFeeTag(null)).toBeNull();
    const summary = { names: ['transferFeeConfig', 'permanentDelegate'], hookProgram: null, transferFeeBps: 800, transferFeeNextBps: null, paused: false, defaultFrozen: false, permanentDelegate: true, uiMultiplier: 1, refusal: null };
    const html = renderToStaticMarkup(<TokenSheet title="You receive" popular={[USDC, { ...OPENAI, extensions: summary }]} popularError={false} selected={USDC.mint} usdcMint={USDC_MINT} balances={null} balancesUpdating={false} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain('<span class="row-fee warn"> · High fee 8%</span>');
    expect(html).toContain('<span class="row-issuer"> · Issuer control</span>');
    expect(html).not.toContain('Not supported');
  });
});
