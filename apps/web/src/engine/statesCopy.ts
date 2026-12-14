// Every message of the M6 states in one list (engine/states.ts, fade/results.ts and the live
// engine), for the tests that hold them to Fade's wording and to the mainnet bundle check. Tests only.
import { FAILED_ON_CHAIN, LIMITS_MOVED, NO_ROOM, PAUSED, REFUSALS, WALLET_CHANGED, WALLET_UNCHECKED } from './fade/results';
import * as states from './states';
import { NO_ROUTE } from './live/engine';
import { LiveEngineUnavailable } from './live';

export const allStateCopy = (): string[] => [
  ...new Set([
    ...Object.values(states as Record<string, unknown>).filter((v): v is string => typeof v === 'string'),
    ...Object.values(REFUSALS),
    PAUSED,
    NO_ROOM,
    LIMITS_MOVED,
    FAILED_ON_CHAIN,
    WALLET_CHANGED,
    WALLET_UNCHECKED,
    NO_ROUTE,
    new LiveEngineUnavailable().userMessage,
    states.notEligible('BONK'),
    states.notEnoughSol(11_000_000n),
    states.notEnoughSol(1_011_000_000n, true),
    ...states.FADE_CODES_WORDED.map(states.fadeRefusal),
  ]),
];
