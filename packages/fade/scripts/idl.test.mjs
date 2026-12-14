// node --test: the pinned IDL's checks (scripts/idl.mjs), each shown to refuse what it must.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PINNED_IDL, interfaceDiff, pinnedMismatch, readSource, sha256 } from './idl.mjs';

const bytes = readFileSync(PINNED_IDL);
const pinned = JSON.parse(bytes.toString('utf8'));
const copy = () => JSON.parse(bytes.toString('utf8'));

test('the pinned file is the one idl/source.json records, and a changed byte is refused', () => {
  const source = readSource();
  assert.equal(pinnedMismatch(bytes, source), null);
  assert.equal(source.path, 'apps/landing/public/idl/fade.json');
  const changed = Buffer.from(bytes);
  changed[changed.length - 2] ^= 1;
  assert.match(pinnedMismatch(changed, source), /SHA-256/);
  assert.notEqual(sha256(changed), source.sha256);
});

test('the same interface: doc strings, metadata, the program and fixed account addresses aside', () => {
  const other = copy();
  other.address = '5eZqfZ8MdsCUFcredFrbrRLtsAE1L9WPJ6bNZ67ZZxay';
  other.metadata = { ...other.metadata, description: 'another description', repository: 'https://example.test' };
  other.instructions[0].docs = ['another doc'];
  for (const ix of other.instructions) for (const a of ix.accounts) if (a.address) a.address = '11111111111111111111111111111111';
  assert.deepEqual(interfaceDiff(pinned, other), []);
});

test('an argument, an account, a type, an error code or an instruction more or less differs', () => {
  const arg = copy();
  arg.instructions.find((i) => i.name === 'open_entry').args.pop();
  assert.deepEqual(interfaceDiff(pinned, arg), ['instructions: open_entry differs']);

  const account = copy();
  const open = account.instructions.find((i) => i.name === 'open_entry');
  open.accounts[1].writable = !open.accounts[1].writable;
  assert.deepEqual(interfaceDiff(pinned, account), ['instructions: open_entry differs']);

  const type = copy();
  type.types.find((t) => t.name === 'Config').type.fields.reverse();
  assert.deepEqual(interfaceDiff(pinned, type), ['types: Config differs']);

  const error = copy();
  error.errors[0].code += 1;
  assert.match(interfaceDiff(pinned, error).join('\n'), /errors: .* differs/);

  const removed = copy();
  removed.instructions = removed.instructions.filter((i) => i.name !== 'open_entry');
  assert.deepEqual(interfaceDiff(pinned, removed), ['instructions: open_entry is pinned but not in Fade\'s IDL']);

  const reordered = copy();
  reordered.instructions.reverse();
  assert.deepEqual(interfaceDiff(pinned, reordered), ['instructions: the same items in another order']);

  const discriminator = copy();
  discriminator.instructions.find((i) => i.name === 'open_entry').discriminator[0] ^= 1;
  assert.deepEqual(interfaceDiff(pinned, discriminator), ['instructions: open_entry differs']);
});
