import { useCallback, useEffect, useRef, useState } from 'react';
import { engine } from './engine';
import { resolveShare, saveSharePick, type ShareChoice } from './engine/shapeChoice';
import { refreshConfig, startingConfig, type RemoteConfig } from './remoteConfig';
import { SOL_MINT } from './engine/jupiterTokens';
import { resetSimulatedBalances } from './engine/simulated';
import { planEntry, usdc } from './engine/entryPlan';
import { maxAgain, maxAmount } from './engine/maxAmount';
import type { ShapeId } from './engine/rewards';
import type { Balances, HeldTokens, Quote, SentBackStats, SwapPhase, SwapResult, Token } from './engine/types';
import { parseAmount, plainAmount } from './format';
import { Footer } from './ui/Footer';
import { Header } from './ui/Header';
import { backPastSheets, depthOf } from './ui/Sheet';
import { HistoryScreen } from './ui/HistoryScreen';
import { ResultScreen } from './ui/ResultScreen';
import { DevnetSheet, HowItWorksSheet, SimSheet, WalletSheet } from './ui/Sheets';
import { TokenSheet } from './ui/TokenSheet';
import { RiskSheet } from './ui/RiskSheet';
import { asksFirst, markRiskSeen, riskSeen, tokenRisks } from './ui/tokenRisk';
import { SwapScreen, entryPaidBy, usableBalances } from './ui/SwapScreen';
import { connectedIcon, keepBalances, lastBalances, useWallet } from './wallet/useWallet';
import { SHOW_HISTORY } from './features';
import { keepWarm } from './engine/warm';
import { PRICE_REFRESH_MS, QUOTE_DELAY_MS, QUOTE_REFRESH_MS, afterVisible, everyVisible, withFreshPrice } from './refresh';
import { PAUSED_RECHECK_MS, PREPARE_FAILED, QUOTE_FAILED, SWAP_FAILED, noticeOf, retried, retryDelayMs, walletVersionRefusal, type Notice } from './engine/states';

type SheetName = 'wallet' | 'pay' | 'receive' | 'sim' | 'devnet' | 'how' | null;
type View = 'swap' | 'history';
/** The swap sent: its share and odds are the plan's (the share the swap uses), null when none was known. */
type Submitted = { id: string; quote: Quote; shape: ShapeId | null; odds: number | null };

// The network chip and its sheet: devnet and the dev server's simulation only, never a mainnet build.
const CHIP =
  import.meta.env.VITE_FADE_NETWORK === 'devnet'
    ? ({ label: 'DEVNET', ariaLabel: 'Devnet', sheet: 'devnet' } as const)
    : import.meta.env.VITE_FADE_NETWORK === 'simulated'
      ? ({ label: 'SIM', ariaLabel: 'Simulation settings', sheet: 'sim' } as const)
      : null;
const NETWORK_USDC = engine.usdcMint;
const [INITIAL_PAY, INITIAL_RECEIVE] = engine.initialPair;
/** The balances read again when the page comes back after this long (a phone back from its wallet app). */
const BALANCES_STALE_MS = 30_000;

export const App = () => {
  const wallet = useWallet();
  const owner = wallet.account?.address ?? null;

  const [sheet, setSheet] = useState<SheetName>(null);
  // a token's risks (ui/RiskSheet.tsx, D18): asked before a pick takes effect, or opened again from the screen
  const [risk, setRisk] = useState<{ token: Token; side: 'pay' | 'receive'; from: 'pick' | 'screen' } | null>(null);
  const [pay, setPay] = useState<Token>(INITIAL_PAY);
  const [receive, setReceive] = useState<Token>(INITIAL_RECEIVE);
  const [popular, setPopular] = useState<Token[] | null>(null);
  const [popularError, setPopularError] = useState(false);
  // empty until the buyer types: no quote, no odds, no reward fee before (founders, 9 December 2026)
  const [amount, setAmount] = useState('');
  // the app's settings (remoteConfig.ts): the device's copy or the compiled defaults at once, then the Worker's
  const [config, setConfig] = useState<RemoteConfig>(() => startingConfig());
  const [choice, setChoice] = useState<ShareChoice>(() => resolveShare(null, config));
  const [balances, setBalances] = useState<Balances | null>(null);
  // the balances on screen were read in this visit (false: those kept from the last one, being read again)
  const [balancesFresh, setBalancesFresh] = useState(false);
  // the last balance read failed (App retries it, the screen says so while none is known)
  const [balancesFailed, setBalancesFailed] = useState(false);
  const balancesFailedRef = useRef(false);
  balancesFailedRef.current = balancesFailed;
  const [balanceTick, setBalanceTick] = useState(0);
  const balanceAttempt = useRef(0);
  const balancesAt = useRef(0);
  const [quote, setQuote] = useState<Quote | null>(null);
  /** What MAX last put in the field, for which token: filled again once its quote says the SOL it needs. */
  const maxFilled = useRef<{ mint: string; value: string } | null>(null);
  /** The last "SOL needed" a quote paying SOL gave. */
  const lastSolNeeded = useRef<number | null>(null);
  // the wallet the quote on screen was asked for (undefined: none asked yet): his own share tier
  // prices it, so a quote asked before he connected offers no swap until his own lands
  const [quoteOwner, setQuoteOwner] = useState<string | null | undefined>(undefined);
  const [quoteNotice, setQuoteNotice] = useState<Notice | null>(null);
  // a busy or offline quote is retried with a backoff (engine/states.ts retryDelayMs), one at a time
  const [retryTick, setRetryTick] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryAttempt = useRef(0);
  const isRetry = useRef(false);
  // the quote's own refresh (every two minutes): Fade's state read again for it, not the one kept. A
  // retry (the backoff, the paused recheck, the buyer's "Try again") takes the one kept while it is
  // valid: the failure it follows was Jupiter's, or a read that left nothing kept (engine/live/engine.ts)
  const freshRead = useRef(false);
  // the amount or a token set by a tap (MAX, the flip, a token picked): quoted at once, no typing delay
  const tapped = useRef(false);
  // what the quote last ran for: a new wallet, or a token's price now known, keeps the quote on screen
  const quoteInputs = useRef<{ pay: string; receive: string; qty: number; owner: string | null; refreshKey: number; payPriced: boolean; receivePriced: boolean } | null>(null);
  // the last quote ended with nothing on screen and no timer of its own to ask again (refused, or no
  // route): a price that moves is then a reason to ask again
  const quoteIdle = useRef(false);
  const [stats, setStats] = useState<SentBackStats | null>(null);
  const [phase, setPhase] = useState<SwapPhase | null>(null);
  const [submitted, setSubmitted] = useState<Submitted | null>(null);
  const [result, setResult] = useState<SwapResult | null>(null);
  const [error, setError] = useState<Notice | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const phaseRef = useRef<SwapPhase | null>(null);
  const [view, setView] = useState<View>(() => (SHOW_HISTORY && window.history.state?.view === 'history' ? 'history' : 'swap'));

  useEffect(() => {
    const onPop = (e: PopStateEvent) => setView(SHOW_HISTORY && e.state?.view === 'history' ? 'history' : 'swap');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const openHistory = () => {
    if (view === 'history') return;
    // opened from the wallet menu: the menu's own entry (ui/Sheet.tsx) becomes the history view's,
    // so the back key from it lands on the swap screen at once
    if (depthOf(window.history.state) > 0) window.history.replaceState({ view: 'history' }, '');
    else window.history.pushState({ view: 'history' }, '');
    setView('history');
    window.scrollTo(0, 0);
  };

  const closeHistory = () => {
    // the history view's entry and any menu's above it, at once (ui/Sheet.tsx): a wallet menu left
    // open on the history, or closed by the same tap, never keeps the history on screen
    if (window.history.state?.view === 'history') backPastSheets(1);
    else setView('swap');
  };

  const goHome = () => {
    if (view === 'history') closeHistory();
    if (result) {
      setResult(null);
      setSubmitted(null);
    }
    window.scrollTo(0, 0);
  };

  const qty = parseAmount(amount);
  // the tokens on screen: read first, so a long token list never leaves them out
  const balanceMints = useRef<string[]>([]);
  balanceMints.current = [...new Set([pay.mint, receive.mint, NETWORK_USDC])];

  useEffect(() => {
    let live = true;
    void refreshConfig().then((fresh) => live && fresh && setConfig(fresh));
    return () => {
      live = false;
    };
  }, []);

  // the buyer's own pick wins over the settings, even when they arrive after it
  useEffect(() => setChoice(resolveShare(owner, config)), [owner, config]);

  useEffect(() => {
    engine
      .popularTokens()
      .then(setPopular)
      .catch(() => setPopularError(true));
  }, []);

  // the tokens on screen as they are now, for the timers and the quote (which follow their mints, not
  // each new price)
  const tokensRef = useRef({ pay, receive });
  tokensRef.current = { pay, receive };

  // The prices: read when a token changes, then every minute while the page is seen (refresh.ts). A
  // price that did not move keeps the token as it was; one that moved never asks a quote by itself
  // (the quote has its own refresh), unless the last quote left nothing on screen and nothing to
  // ask again.
  useEffect(() => {
    let live = true;
    const refresh = () => {
      const { pay: p, receive: r } = tokensRef.current;
      engine
        .refreshTokens([p, r])
        .then(([freshPay, freshReceive]) => {
          if (!live) return;
          const { pay: curPay, receive: curReceive } = tokensRef.current;
          const moved = withFreshPrice(curPay, freshPay) !== curPay || withFreshPrice(curReceive, freshReceive) !== curReceive;
          setPay((cur) => withFreshPrice(cur, freshPay));
          setReceive((cur) => withFreshPrice(cur, freshReceive));
          if (moved && quoteIdle.current) retryQuote();
        })
        .catch(() => undefined);
    };
    refresh();
    const stop = everyVisible(refresh, PRICE_REFRESH_MS);
    return () => {
      live = false;
      stop();
    };
  }, [pay.mint, receive.mint]);

  // The balances: read on connect, as the swap lands and after each swap, and again when a read
  // failed (the quotes' backoff, then on the buyer's "Retry"), when the page comes back after a while
  // (a phone returning from its wallet app, where a read made in the background may have been
  // dropped), and when the token paid with was never read (found by search after the read). A failed
  // read keeps the balances already read; none read yet, the screen says the balance is unavailable.
  // At connect, the wallet's balances last read on this device show at once, marked as updating
  // (no MAX, no "Not enough") until the read lands (wallet/useWallet.ts `lastBalances`).
  useEffect(() => {
    // another wallet: nothing of the last one's balances stays on screen
    setBalances(owner ? lastBalances(owner) : null);
    setBalancesFresh(false);
    setBalancesFailed(false);
    balanceAttempt.current = 0;
  }, [owner]);

  // Fade's state his quotes read, read as he connects (the live engine keeps it a minute): the quote
  // he asks next waits on no read of its own
  useEffect(() => {
    if (owner) engine.warmQuote?.(owner);
  }, [owner]);

  useEffect(() => {
    if (!owner) return;
    let live = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const onScreen = balanceMints.current;
    engine
      .balances(owner, onScreen)
      .then((b) => {
        if (!live) return;
        // a token on screen the engine did not answer for is one the wallet does not hold
        const read = { ...b };
        for (const m of onScreen) read[m] ??= 0;
        balanceAttempt.current = 0;
        balancesAt.current = Date.now();
        setBalances(read);
        setBalancesFresh(true);
        setBalancesFailed(false);
        keepBalances(owner, read);
      })
      .catch(() => {
        if (!live) return;
        setBalancesFailed(true);
        const wait = retryDelayMs(balanceAttempt.current, null);
        if (wait === null) return;
        balanceAttempt.current += 1;
        retryTimer = setTimeout(() => setBalanceTick((t) => t + 1), wait);
      });
    return () => {
      live = false;
      clearTimeout(retryTimer);
    };
  }, [owner, refreshKey, balanceTick]);

  // the token paid with, never read: one read for it (the read answers every token on screen); the
  // balances kept from the last visit wait for the read under way, which asks for it
  const payUnread = balancesFresh && balances !== null && !(pay.mint in balances);
  useEffect(() => {
    if (payUnread) setBalanceTick((t) => t + 1);
  }, [payUnread, pay.mint]);

  useEffect(() => {
    if (!owner) return;
    const onBack = () => {
      if (document.visibilityState !== 'visible') return;
      if (!balancesFailedRef.current && Date.now() - balancesAt.current < BALANCES_STALE_MS) return;
      balanceAttempt.current = 0;
      setBalanceTick((t) => t + 1);
    };
    document.addEventListener('visibilitychange', onBack);
    window.addEventListener('focus', onBack);
    return () => {
      document.removeEventListener('visibilitychange', onBack);
      window.removeEventListener('focus', onBack);
    };
  }, [owner]);

  // The tokens the wallet holds (engine `heldTokens`, the live engine's one read of his token
  // accounts): read as the token picker opens, again only once his balances were read since, so the
  // picker lists them first. A failure leaves the picker as it was, ordered by the balances read.
  const [held, setHeld] = useState<(HeldTokens & { owner: string; at: number }) | null>(null);
  const heldReading = useRef<string | null>(null);
  const picking = sheet === 'pay' || sheet === 'receive';
  useEffect(() => {
    if (!picking || !owner || !engine.heldTokens || heldReading.current === owner) return;
    if (held && held.owner === owner && held.at >= balancesAt.current) return;
    const at = Date.now();
    heldReading.current = owner;
    engine
      .heldTokens(owner)
      .then((h) => setHeld({ ...h, owner, at }))
      .catch(() => undefined)
      .finally(() => {
        if (heldReading.current === owner) heldReading.current = null;
      });
  }, [picking, owner, held]);

  const retryBalances = () => {
    balanceAttempt.current = 0;
    setBalancesFailed(false);
    setBalanceTick((t) => t + 1);
  };

  useEffect(() => {
    let live = true;
    engine
      .stats()
      .then((s) => live && setStats(s))
      .catch(() => live && setStats(null));
    return () => {
      live = false;
    };
  }, [refreshKey]);

  // a token's price known or not changes the quote (its value in USD, the price check): a moved price
  // does not, the quote's own refresh picks it up
  const payPriced = pay.usdPrice !== null;
  const receivePriced = receive.usdPrice !== null;
  useEffect(() => {
    // a retry (or the quote's own refresh) keeps what is on screen while it runs, and so does the same
    // swap for a new wallet (connected, switched) or with a token's price now known: anything else
    // starts over
    const prev = quoteInputs.current;
    const next = { pay: pay.mint, receive: receive.mint, qty, owner, refreshKey, payPriced, receivePriced };
    quoteInputs.current = next;
    const sameSwap = prev !== null && prev.pay === next.pay && prev.receive === next.receive && prev.qty === next.qty && prev.refreshKey === next.refreshKey;
    const kept = sameSwap && (prev.owner !== next.owner || prev.payPriced !== next.payPriced || prev.receivePriced !== next.receivePriced);
    const retry = isRetry.current || kept;
    isRetry.current = false;
    const fresh = freshRead.current;
    freshRead.current = false;
    const tap = tapped.current;
    tapped.current = false;
    quoteIdle.current = false;
    if (!retry) {
      setQuote(null);
      setQuoteNotice(null);
      retryAttempt.current = 0;
    }
    // a retry in flight still reads as "Trying again": no second quote beside it
    if (!retry) setRetrying(false);
    if (qty <= 0) return setRetrying(false);
    // Fade's state the quote reads, read now as he types (the live engine; nothing when the one it
    // keeps is recent): the quote after the typing delay starts no read of its own, it takes this one.
    // With a state kept (a quote within the last minute) it waits on no read; without one (a visit's
    // first quote, the first after a swap or after a minute without one) it still waits for what is
    // left of this read when the read takes longer than the typing and the delay
    if (!retry) engine.warmQuote?.(owner);
    let live = true;
    let stopRetry = () => {};
    let stopRefresh = () => {};
    /** The next quote of the same swap: the quote's own refresh (`fresh`, Fade's state read again), or a retry. */
    const askAgain = (fresh: boolean) => () => {
      isRetry.current = true;
      freshRead.current = fresh;
      setRetryTick((t) => t + 1);
    };
    const timer = setTimeout(
      () =>
        engine
          .quote(tokensRef.current.pay, tokensRef.current.receive, qty, owner, { fresh })
          .then((q) => {
            if (!live) return;
            retryAttempt.current = 0;
            setRetrying(false);
            setQuoteNotice(null);
            setQuote(q);
            setQuoteOwner(owner);
            if (!q) {
              quoteIdle.current = true;
              return;
            }
            // the quote on screen asked again a while after it landed, while the page is seen
            // (refresh.ts), kept on screen until the new one lands
            stopRefresh = afterVisible(askAgain(true), QUOTE_REFRESH_MS);
          })
          .catch((e: unknown) => {
            if (!live) return;
            const n = noticeOf(e, QUOTE_FAILED);
            setQuote(null);
            setQuoteNotice(n);
            // busy or offline: the backoff; paused: one quote a minute, so the screen comes back by itself
            const wait = retried(n) ? retryDelayMs(retryAttempt.current, n.retryAfterSecs) : n.kind === 'paused' ? PAUSED_RECHECK_MS : null;
            setRetrying(wait !== null && retried(n));
            if (wait === null) {
              quoteIdle.current = true;
              return;
            }
            if (retried(n)) retryAttempt.current += 1;
            // like the quote's own refresh, none while the page is hidden: a retry or a paused recheck
            // due then is asked once the page is seen again (refresh.ts). It takes Fade's state kept
            // while it is valid: a busy Jupiter costs no RPC read, and its answer waits on none
            stopRetry = afterVisible(askAgain(false), wait);
          }),
      // the typing delay is for typing: a retry, a tap or a new wallet is quoted at once
      retry || tap ? 0 : QUOTE_DELAY_MS,
    );
    return () => {
      live = false;
      clearTimeout(timer);
      stopRetry();
      stopRefresh();
    };
    // refreshKey: a fresh quote after every swap attempt, so a refusal over a moved price shows the new one
  }, [pay.mint, receive.mint, payPriced, receivePriced, qty, owner, refreshKey, retryTick]);

  // the swap's reads sent ahead while a quote is shown to a connected wallet (engine/warm.ts), none
  // during a swap. Their two minutes run from when a quote showed, not from each of its refreshes:
  // the quote's own refresh (refresh.ts, every two minutes) keeps it shown, so a quote left on
  // screen costs no read past its first two minutes
  const quoteShown = quote !== null;
  useEffect(() => {
    if (!quoteShown || !owner || submitted || !engine.prefetch) return;
    return keepWarm(() => engine.prefetch!(owner));
  }, [quoteShown, owner, submitted]);

  const retryQuote = () => {
    retryAttempt.current = 0;
    isRetry.current = true;
    setRetryTick((t) => t + 1);
  };

  /** The amount typed: quoted after the typing delay (src/refresh.ts QUOTE_DELAY_MS). */
  const typeAmount = (value: string) => {
    tapped.current = false;
    setAmount(value);
  };
  /** The amount set by a tap: quoted at once. */
  const tapAmount = (value: string) => {
    tapped.current = true;
    setAmount(value);
  };

  /** A token the swap cannot carry: USDC on its side, the other token kept. */
  const putUsdc = (side: 'pay' | 'receive') => {
    const usdcToken = popular?.find((t) => t.mint === NETWORK_USDC) ?? (INITIAL_PAY.mint === NETWORK_USDC ? INITIAL_PAY : null);
    if (!usdcToken) return;
    tapped.current = true;
    if (side === 'pay') setPay(usdcToken);
    else setReceive(usdcToken);
  };

  useEffect(() => {
    if (owner && sheet === 'wallet') setSheet(null);
  }, [owner, sheet]);

  const pickShape = (shape: ShapeId) => {
    setChoice((c) => ({ ...c, shape, explicit: true }));
    saveSharePick(owner, shape);
  };

  /**
   * A share capped below this swap: the amount set to that share's cap, and the share picked. In
   * USDC the cap is the amount; in another token, the amount scaled from the quote's value, a
   * hair under so the swap's value (priced at the quote) stays within the cap.
   */
  const fitShape = (shape: ShapeId, maxUsd: number) => {
    if (!quote || quote.usd <= 0) return;
    const factor = 10 ** pay.decimals;
    const scaled = pay.mint === NETWORK_USDC ? maxUsd : (quote.inAmount * maxUsd * 0.995) / quote.usd;
    tapAmount(plainAmount(Math.floor(Math.min(scaled, quote.inAmount) * factor) / factor, pay.decimals));
    pickShape(shape);
  };

  /**
   * A token picked: one that carries a risk (ui/tokenRisk.ts `asksFirst`) and whose risks were not
   * seen in this session opens its sheet first, the pick taking effect on "Continue"; any other pick
   * at once. Nothing is refused (D18).
   */
  const pickToken = (side: 'pay' | 'receive', token: Token) => {
    const current = side === 'pay' ? pay : receive;
    const other = side === 'pay' ? receive : pay;
    // a token already on screen (picked again, or a flip) does not ask: that holds only while every
    // way onto the screen is this pick, the network's USDC or the pinned SOL. A deep link or a pair
    // restored from storage, if one is ever added, must go through this check too.
    if (token.mint !== current.mint && token.mint !== other.mint && asksFirst(tokenRisks(token, NETWORK_USDC)) && !riskSeen(token.mint)) {
      setSheet(null);
      setRisk({ token, side, from: 'pick' });
      return;
    }
    applyPick(side, token);
  };

  const applyPick = (side: 'pay' | 'receive', token: Token) => {
    tapped.current = true;
    const other = side === 'pay' ? receive : pay;
    if (token.mint === other.mint) {
      setPay(receive);
      setReceive(pay);
    } else if (side === 'pay') setPay(token);
    else setReceive(token);
    setSheet(null);
  };

  const plan = quote ? planEntry(quote.value, choice.shape, quote.limits) : null;
  // the balances the screen and the swap go by: none of those kept from the last visit once their
  // read failed (the screen then says the balance is unavailable)
  const usable = usableBalances(balances, balancesFresh, balancesFailed);
  // the picker's: those read, and those of the tokens found in the wallet, the fresher winning
  const heldNow = held && held.owner === owner ? held : null;
  const pickerBalances = heldNow ? (balancesFresh ? { ...heldNow.balances, ...usable } : { ...usable, ...heldNow.balances }) : usable;

  // the last "SOL needed" a quote paying SOL gave: MAX keeps it until this pair's own quote lands
  if (quote?.pay.mint === SOL_MINT && quote.solNeededSol != null) lastSolNeeded.current = quote.solNeededSol;

  // MAX: the balance less what the swap needs besides its amount (engine/maxAmount.ts), on the
  // balances the screen goes by (MAX is off while they are being read again)
  const maxOf = () =>
    maxAmount({
      pay,
      receiveMint: receive.mint,
      usdcMint: NETWORK_USDC,
      solMint: SOL_MINT,
      balance: usable?.[pay.mint] ?? 0,
      usdcHeld: usable?.[NETWORK_USDC] ?? 0,
      solNeededSol: quote?.pay.mint === SOL_MINT && quote.solNeededSol != null ? quote.solNeededSol : lastSolNeeded.current,
      // a transfer fee comes on top of what the swap spends: the quote's in force, else the Worker's read
      payFeeBps: quote?.pay.mint === pay.mint && quote.transferFee?.pay ? quote.transferFee.pay.bps : (pay.extensions?.transferFeeBps ?? 0),
    });

  // paying SOL, MAX tapped before this swap's quote kept the last SOL needed known (or the reserve):
  // once the quote of that amount says what it needs, MAX is filled again from it, so the field
  // never stays at an amount the screen then calls "Not enough SOL"
  useEffect(() => {
    const filled = maxFilled.current;
    if (!filled || filled.mint !== pay.mint || filled.value !== amount) return;
    const again = maxAgain(filled.value, pay, quote, maxOf());
    if (again === null) return;
    maxFilled.current = { mint: pay.mint, value: again };
    tapAmount(again);
  }, [quote]);

  const fillMax = () => {
    const value = plainAmount(maxOf(), pay.decimals);
    maxFilled.current = { mint: pay.mint, value };
    tapAmount(value);
  };

  const flip = () => {
    tapped.current = true;
    if (quote) setAmount(String(+quote.outAmount.toFixed(receive.displayDecimals)));
    setPay(receive);
    setReceive(pay);
  };

  const onPhase = useCallback((next: SwapPhase) => {
    phaseRef.current = next;
    setPhase(next);
    // landed: his balances read at once, for the screen he comes back to (the quote waits for the swap's end)
    if (next === 'resolving') {
      balanceAttempt.current = 0;
      setBalanceTick((t) => t + 1);
    }
  }, []);

  // a connected wallet without signTransaction is told at once; one that does not declare v1 is not:
  // the declaration is a hint, and only its failure to sign the swap says NO_V1 (engine/states.ts `signRefusal`)
  const versionRefused = engine.needsV1 && owner ? walletVersionRefusal(wallet.versions) : null;
  const walletNotice = versionRefused ? noticeOf(versionRefused, PREPARE_FAILED) : null;

  const swap = async () => {
    if (!quote || !owner) return;
    setError(null);
    // the share and odds the swap uses (a default that does not fit gives way to the one that does),
    // never the share remembered
    setSubmitted({ id: crypto.randomUUID(), quote, shape: plan?.ok ? plan.shape : null, odds: plan?.ok ? plan.odds : null });
    try {
      const r = await engine.swap(
        {
          owner,
          quote,
          shape: choice.shape,
          defaultShape: choice.defaultShape,
          defaultSource: choice.defaultSource,
          signMessage: wallet.signMessage,
          signTransaction: wallet.signTransaction,
          versions: wallet.versions,
          // no USDC side: how the screen shows the entry paid (SwapScreen), held to the engine's fresh read
          ...(quote.conversion && plan?.ok ? { entryPaidBy: entryPaidBy(usable, NETWORK_USDC, usdc(plan.cost)) } : {}),
          // the fee of the transaction the wallet is asked to sign, not the quote's estimate
          onNetworkFee: (networkFeeSol) => setQuote((q) => (q ? { ...q, networkFeeSol } : q)),
        },
        onPhase,
      );
      setResult(r);
      window.scrollTo(0, 0);
    } catch (e) {
      setSubmitted(null);
      // 'signing' runs from the build to the wallet: the wallet's own answers are worded by the engine
      const sent = phaseRef.current === 'confirming' || phaseRef.current === 'resolving';
      setError(noticeOf(e, sent ? SWAP_FAILED : PREPARE_FAILED, sent));
    } finally {
      phaseRef.current = null;
      setPhase(null);
      setRefreshKey((k) => k + 1);
    }
  };

  const connectWallet = async (target: Parameters<typeof wallet.connect>[0]) => {
    await wallet.connect(target).catch(() => undefined);
  };

  // The history holds to the screen's height, its list scrolling inside it (styles.css .app-fixed):
  // there the footer ends the list, so it takes none of the list's height and still shows Fade's links.
  const historyShown = SHOW_HISTORY && view === 'history' && owner !== null;
  const footer = <Footer stats={stats} showStats={!submitted && view === 'swap'} showPromo={!submitted && view === 'swap'} />;

  return (
    <main className={`app${historyShown ? ' app-fixed' : ''}`}>
      <Header
        address={owner}
        walletIcon={connectedIcon(wallet.wallet, wallet.account)}
        onConnect={() => setSheet('wallet')}
        onDisconnect={() => {
          if (view === 'history') closeHistory();
          wallet.disconnect();
        }}
        onHistory={openHistory}
        chip={CHIP && { label: CHIP.label, ariaLabel: CHIP.ariaLabel, onOpen: () => setSheet(CHIP.sheet) }}
        onHome={goHome}
      />

      {historyShown ? (
        <HistoryScreen owner={owner} onBack={closeHistory} footer={footer} />
      ) : submitted && (result || phase === 'resolving') ? (
        <ResultScreen
          key={submitted.id}
          quote={submitted.quote}
          shape={submitted.shape}
          odds={submitted.odds}
          result={result}
          owner={owner}
          onDone={() => {
            setResult(null);
            setSubmitted(null);
          }}
        />
      ) : (
        <SwapScreen
          connected={owner !== null}
          pay={pay}
          receive={receive}
          amount={amount}
          quote={quote}
          quoteOwned={quote !== null && quoteOwner === owner}
          quoteNotice={quoteNotice}
          retrying={retrying}
          balances={balances}
          balancesFresh={balancesFresh}
          balancesFailed={balancesFailed}
          onRetryBalances={retryBalances}
          shape={choice.shape}
          shapePicked={choice.explicit}
          plan={plan}
          usdcMint={NETWORK_USDC}
          phase={phase}
          error={error ?? walletNotice}
          onAmount={typeAmount}
          onFillMinimum={(min) => tapAmount(plainAmount(min, pay.decimals))}
          onMax={fillMax}
          onOpenPay={() => setSheet('pay')}
          onOpenReceive={() => setSheet('receive')}
          onFlip={flip}
          onShape={pickShape}
          onFitShape={fitShape}
          onHowItWorks={() => setSheet('how')}
          onConnect={() => setSheet('wallet')}
          onSwap={swap}
          onRetry={retryQuote}
          onUseUsdc={putUsdc}
          onRisk={(side) => setRisk({ token: side === 'pay' ? pay : receive, side, from: 'screen' })}
        />
      )}

      {!historyShown && footer}

      {sheet === 'wallet' && (
        <WalletSheet
          wallets={wallet.wallets}
          connecting={wallet.connecting}
          error={wallet.error}
          onPick={connectWallet}
          onClose={() => setSheet(null)}
        />
      )}
      {(sheet === 'pay' || sheet === 'receive') && (
        <TokenSheet
          title={sheet === 'pay' ? 'You pay' : 'You receive'}
          popular={popular}
          popularError={popularError}
          selected={sheet === 'pay' ? pay.mint : receive.mint}
          usdcMint={NETWORK_USDC}
          balances={pickerBalances}
          balancesUpdating={owner !== null && !balancesFresh}
          held={heldNow?.tokens}
          onPick={(t) => pickToken(sheet, t)}
          onClose={() => setSheet(null)}
        />
      )}
      {risk && !sheet && (
        <RiskSheet
          key={risk.token.mint}
          token={risk.token}
          risks={tokenRisks(risk.token, NETWORK_USDC)}
          priceImpactPct={risk.from === 'screen' && quote && (quote.pay.mint === risk.token.mint || quote.receive.mint === risk.token.mint) ? quote.priceImpactPct : null}
          onContinue={() => {
            markRiskSeen(risk.token.mint);
            if (risk.from === 'pick') applyPick(risk.side, risk.token);
            setRisk(null);
          }}
          onPickAnother={() => {
            setRisk(null);
            setSheet(risk.side);
          }}
          onClose={() => setRisk(null)}
        />
      )}
      {sheet === 'how' && (
        <HowItWorksSheet usd={quote?.usd ?? null} plan={plan} proofUrl={stats?.proofUrl ?? null} onClose={() => setSheet(null)} />
      )}
      {import.meta.env.VITE_FADE_NETWORK === 'devnet' && sheet === 'devnet' && <DevnetSheet owner={owner} onClose={() => setSheet(null)} />}
      {import.meta.env.VITE_FADE_NETWORK === 'simulated' && sheet === 'sim' && (
        <SimSheet
          onResetBalances={() => {
            if (owner) resetSimulatedBalances(owner);
            setRefreshKey((k) => k + 1);
          }}
          onClose={() => setSheet(null)}
        />
      )}
    </main>
  );
};
