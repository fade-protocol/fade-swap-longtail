// The runtime's error names behind a refused send's "Details" (live/rpcErrorNames.ts), held to the
// codes @solana/kit gives them: every name at its place, so a kit that reorders them fails here.
import { describe, expect, it } from 'vitest';
import * as kit from '@solana/kit';
import { SolanaError } from '@solana/kit';
import { INSTRUCTION_ERROR_BASE, INSTRUCTION_ERROR_NAMES, TRANSACTION_ERROR_BASE, TRANSACTION_ERROR_NAMES, runtimeErrorOf } from './rpcErrorNames';

const snake = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
const constant = (prefix: string, name: string) => (kit as unknown as Record<string, unknown>)[`${prefix}${snake(name)}`];

describe('the runtime’s error names, at kit’s codes', () => {
  it('every instruction error name is kit’s constant for its code', () => {
    expect(constant('SOLANA_ERROR__INSTRUCTION_ERROR__', 'Unknown')).toBe(INSTRUCTION_ERROR_BASE);
    for (const [i, name] of INSTRUCTION_ERROR_NAMES.entries()) expect([name, constant('SOLANA_ERROR__INSTRUCTION_ERROR__', name)]).toEqual([name, INSTRUCTION_ERROR_BASE + 1 + i]);
  });

  it('every transaction error name is kit’s constant for its code', () => {
    expect(constant('SOLANA_ERROR__TRANSACTION_ERROR__', 'Unknown')).toBe(TRANSACTION_ERROR_BASE);
    for (const [i, name] of TRANSACTION_ERROR_NAMES.entries()) expect([name, constant('SOLANA_ERROR__TRANSACTION_ERROR__', name)]).toEqual([name, TRANSACTION_ERROR_BASE + 1 + i]);
  });

  it('reads kit’s errors back: a custom code with its index, a named instruction error, a transaction error, an unknown name kept plain', () => {
    expect(runtimeErrorOf(new SolanaError(kit.SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, { code: 6001, index: 4 }))).toEqual({ index: 4, custom: 6001, name: 'Custom' });
    expect(runtimeErrorOf(new SolanaError(kit.SOLANA_ERROR__INSTRUCTION_ERROR__COMPUTATIONAL_BUDGET_EXCEEDED, { index: 7 }))).toEqual({ index: 7, custom: null, name: 'ComputationalBudgetExceeded' });
    expect(runtimeErrorOf(new SolanaError(kit.SOLANA_ERROR__TRANSACTION_ERROR__MAX_LOADED_ACCOUNTS_DATA_SIZE_EXCEEDED))).toEqual({ index: null, custom: null, name: 'MaxLoadedAccountsDataSizeExceeded' });
    expect(runtimeErrorOf(new SolanaError(kit.SOLANA_ERROR__INSTRUCTION_ERROR__UNKNOWN, { errorName: 'SomethingNew', index: 2 }))).toEqual({ index: 2, custom: null, name: 'SomethingNew' });
    expect(runtimeErrorOf(new SolanaError(kit.SOLANA_ERROR__TRANSACTION_ERROR__UNKNOWN, { errorName: 'not a name: https://x.invalid' }))).toEqual({ index: null, custom: null, name: 'Unknown' });
    expect(runtimeErrorOf(new Error('x'))).toBeNull();
    expect(runtimeErrorOf(new SolanaError(kit.SOLANA_ERROR__JSON_RPC__INVALID_PARAMS, { __serverMessage: 'x' }))).toBeNull();
  });
});
