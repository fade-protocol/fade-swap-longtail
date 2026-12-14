// Generate Fade Swap's Fade client (@solana/kit) from Fade's published IDL, as any partner would.
//
// The IDL is idl/fade.json, a byte copy of the file Fade publishes (fade-protocol/fade
// apps/landing/public/idl/fade.json, served at fade.finance/idl/fade.json), recorded with its Fade
// commit and SHA-256 in idl/source.json. It names Fade's devnet program and USDC mint: nothing in
// the app takes an address from it (every Fade address is derived from the network's program), so
// the same client serves devnet and mainnet. To update: `pnpm --filter @swapback/fade idl:pull
// <fade>/apps/landing/public/idl/fade.json <commit>` (scripts/idl.mjs), then commit idl/ and
// src/generated/. `--check` renders into a temporary directory and fails when src/generated differs.
//
// Absent optional accounts are left out (Codama's `omitted` strategy): `open_entry` reads its
// optional tail through its `present` mask, never through a placeholder address.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bottomUpTransformerVisitor, createFromRoot, instructionNode, visit } from 'codama';
import { rootNodeFromAnchor } from '@codama/nodes-from-anchor';
import { renderVisitor } from '@codama/renderers-js';
import { pinnedMismatch, readSource } from './idl.mjs';

const DEVNET_PROGRAM = 'FADEqXiuK5nK2KgigvUXMKRxccN27Nq7CwSLggwoWT3z';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const raw = readFileSync(join(root, 'idl', 'fade.json'));
const mismatch = pinnedMismatch(raw, readSource());
if (mismatch) throw new Error(mismatch);
const idl = JSON.parse(raw.toString('utf8'));
if (idl.address !== DEVNET_PROGRAM) throw new Error(`idl/fade.json names ${idl.address}, expected the devnet program`);

const tree = visit(
  rootNodeFromAnchor(idl),
  bottomUpTransformerVisitor([
    {
      select: '[instructionNode]',
      transform: (node) => instructionNode({ ...node, optionalAccountStrategy: 'omitted' }),
    },
  ]),
);

const check = process.argv.includes('--check');
const out = check ? mkdtempSync(join(tmpdir(), 'fade-generated-')) : root;

await createFromRoot(tree).accept(
  renderVisitor(out, {
    generatedFolder: join('src', 'generated'),
    deleteFolderBeforeRendering: true,
    formatCode: false,
    syncPackageJson: false,
    kitImportStrategy: 'preferRoot',
  }),
);

/** Every file under `dir`, relative to it, with its bytes. */
const files = (dir, base = dir, acc = new Map()) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) files(p, base, acc);
    else acc.set(p.slice(base.length + 1), readFileSync(p));
  }
  return acc;
};

if (check) {
  const want = files(join(out, 'src', 'generated'));
  const have = files(join(root, 'src', 'generated'));
  rmSync(out, { recursive: true, force: true });
  const stale = [...new Set([...want.keys(), ...have.keys()])].filter((f) => !want.get(f)?.equals(have.get(f) ?? Buffer.alloc(0)) || !have.has(f));
  if (stale.length) {
    console.error(`generate --check: src/generated is not what idl/fade.json generates (${stale.length} files, e.g. ${stale.slice(0, 3).join(', ')}): run \`pnpm --filter @swapback/fade generate\``);
    process.exit(1);
  }
  console.log('generate --check: src/generated is what idl/fade.json generates');
} else console.log('idl/fade.json -> src/generated');
