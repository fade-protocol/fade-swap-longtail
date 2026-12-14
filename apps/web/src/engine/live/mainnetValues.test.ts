// The committed mainnet values (apps/web/mainnet-values.json, docs/mainnet-values.md) as the
// founders gave them, held to what they stand for: Fade Swap's share account is the associated USDC
// account of Fade Swap's own cold key (docs/architecture.md A10), derived here rather than trusted.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { address, isOffCurveAddress } from '@solana/kit';
import { findAta } from '../fade/state';
import { MAINNET_USDC, mainnetPlaceholders, parseMainnetValues, readMainnetConfig, unsuppliedValues } from './config';

const values = parseMainnetValues(readFileSync(new URL('../../../mainnet-values.json', import.meta.url), 'utf8'));

/** Fade Swap's mainnet share-account owner (founders, 7 December 2026): a cold key, in no app and no server. */
const SHARE_OWNER = 'swap26Y4UpScmvCVe3gNjw2Bry9hjwZyPtFaM1F5Vdr';

describe('mainnet-values.json', () => {
  it('supplies every value, a valid mainnet configuration with no placeholder', () => {
    expect(unsuppliedValues(values)).toEqual([]);
    const cfg = readMainnetConfig(values)!;
    expect(cfg).not.toBeNull();
    expect(mainnetPlaceholders(cfg)).toEqual([]);
    expect(cfg.usdcMint).toBe(MAINNET_USDC);
  });

  it('names as the share account the associated mainnet USDC account of Fade Swap’s cold key', async () => {
    // a wallet key, not a program address: only a key can sign for the account if it ever must
    expect(isOffCurveAddress(address(SHARE_OWNER))).toBe(false);
    const ata = await findAta(address(SHARE_OWNER), address(MAINNET_USDC));
    expect(ata).toBe('6Q11MixNtbHNbYT2oPHq9EdYq6QEZd8StoxMGB8hdzyL');
    expect(values.VITE_MAINNET_SHARE_ACCOUNT).toBe(ata);
  });

  it('keeps the share account apart from the program, the mint and the owner key itself', () => {
    const share = values.VITE_MAINNET_SHARE_ACCOUNT;
    expect([values.VITE_MAINNET_FADE_PROGRAM, values.VITE_MAINNET_USDC_MINT, SHARE_OWNER]).not.toContain(share);
  });
});
