// The RPC calls the live engine makes, on the wire, as @solana/kit sends them: recorded in
// apps/api/test/fixtures/engine-rpc-calls.json, which the Worker's tests feed to its RPC proxy
// (apps/api/test/rpc.test.ts). This test fails when the engine's calls no longer match that
// file: a new method or option the proxy would refuse. UPDATE_RPC_CALLS=1 rewrites it.
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { address, fetchEncodedAccounts, type Base64EncodedWireTransaction, type Signature } from '@solana/kit';
import { proxiedRpc } from './engine';
import { RENT_SYSVAR } from './effects';

const FIXTURE = new URL('../../../../api/test/fixtures/engine-rpc-calls.json', import.meta.url);
const A = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const B = address('So11111111111111111111111111111111111111112');
const WIRE = 'A'.repeat(400) as Base64EncodedWireTransaction;
const SIG = '5'.repeat(88) as Signature;

describe('the live engine’s RPC calls', () => {
  it('are the ones the Worker’s RPC proxy is tested to forward', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (_: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id: string };
      bodies.push({ ...body, id: '0' });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: [] } }), { status: 200 });
    });
    const rpc = proxiedRpc('https://swap.fade.finance/rpc');
    const swallow = (p: Promise<unknown>) => p.catch(() => undefined);
    // as engine/fade/state.ts, live/engine.ts (balances), live/lookupTables.ts and live/preflight.ts read accounts
    await swallow(fetchEncodedAccounts(rpc, [A, B]));
    // as live/preflight.ts reads the route's flags
    await swallow(rpc.getMultipleAccounts([A], { encoding: 'base64', dataSlice: { offset: 0, length: 166 } }).send());
    // as live/engine.ts heldTokens, as the token picker opens
    await swallow(rpc.getTokenAccountsByOwner(A, { programId: address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }).send());
    // as engine/fade/prepare.ts
    await swallow(rpc.getLatestBlockhash({ commitment: 'confirmed' }).send());
    // as live/preflight.ts
    await swallow(
      rpc.simulateTransaction(WIRE, { encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: false, accounts: { addresses: [A, RENT_SYSVAR], encoding: 'base64' }, innerInstructions: true }).send(),
    );
    // as live/send.ts, the first send: the preflight on
    await swallow(rpc.sendTransaction(WIRE, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }).send());
    // as engine/fade/results.ts, the resends
    await swallow(rpc.sendTransaction(WIRE, { encoding: 'base64', skipPreflight: true }).send());
    await swallow(rpc.getSignatureStatuses([SIG]).send());
    vi.unstubAllGlobals();
    if (process.env.UPDATE_RPC_CALLS === '1') writeFileSync(FIXTURE, `${JSON.stringify(bodies, null, 2)}\n`);
    expect(bodies).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });
});
