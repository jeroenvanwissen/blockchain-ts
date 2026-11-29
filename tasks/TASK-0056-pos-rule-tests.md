# TASK-0056: Tests for every PoS block rule

Status: done
Priority: P1
Size: small
Depends on: none
Source: F-056 (reassessment 3, 2026-11-27)

## Why

`_connectBlock` and `_checkSideBlock` enforce the PoS rules, but no test reaches eleven of their errors. Only "kernel input is too young to stake" and "invalid block signature" are tested. TASK-0057 and TASK-0058 move PoS checks earlier (onto side blocks); without tests, a check that gets lost on the way goes unnoticed.

## Scope

Add a test that builds an otherwise valid block breaking each rule, and expects its error:
- `kernel does not meet the stake target`
- `kernel input is missing or spent`
- `kernel input does not have enough confirmations`
- `coinstake must return the stake to the kernel owner`
- `coinstake timestamp must equal the block timestamp`
- `coinstake is only valid as the second transaction`
- `coinstake timestamp is earlier than the kernel input`
- `kernel input public key does not own the stake`
- `coinbase height does not match`
- `PoW blocks must not carry a block signature`
- `wrong consensus type for this height` (side path)

No rule changes.

## Acceptance criteria

- [x] Each rule above has a test that fails if the rule is removed (checked by deleting each check once).
- [x] The tests build blocks through the integration helpers (`openPosChain`, `stakeBlocks` or similar), not by mocking validation.

## Validation

`npm run check`.

## Notes

`src/__tests__/integration/ProofOfStake.test.ts` and `BlockValidation.test.ts` are the natural homes.

## Outcome

**Tests**
- `ProofOfStake.test.ts`, new `block rules` group (9 tests), one block per rule that is valid except for that rule: a kernel spent by the block before; a 1-unit kernel at a slot where it misses the target; the last PoW coinbase as kernel (old enough, one confirmation); a coinstake returning the stake to another address; a coinstake dated a slot before its block; a second coinstake as transaction 2; a coinstake and block signed by a key that doesn't own the kernel; a side block of each wrong type (PoS on block 10, PoW on block 12 beside a PoS block 13).
- `BlockValidation.test.ts` (2 new): a coinbase carrying the next height; a PoW block with a block signature, which its hash doesn't cover.
- `helpers.ts`: `buildStakeBlock` builds a PoS block like `createStakeBlock` but for a given kernel and without the eligibility and target checks; `resealStakeBlock` signs it again after a test changes it. The first new test checks that an unchanged block from `buildStakeBlock` connects.

**Each test fails without its rule**: turning each of the eleven `throw`s into a no-op, one at a time, made its test fail (a script, run once; not committed). Without the owner rule the block is accepted. Without the side-block type check, the PoS side block on block 10 gets as far as a reorganization and is rejected there by the main path with another message.

**One rule can't be reached from chain data.** "Coinstake timestamp is earlier than the kernel input" never fires on a valid chain. No transaction is dated after its block, and the age rule, checked just before, needs the staking block to be no earlier than the kernel's block, so it rejects such a block first. `_checkInputs` would reject it too ("earlier than an output it spends"), since the coinstake is dated with its block. Its test edits the kernel's UTXO entry in memory to reach it. The check stays as a guard; removing it would be a rule change, outside this task.

**Runs**
- `npm run check`: 38 suites, 418 tests, lint clean.
- The new tests take about 11 s of the PoS file's time, mostly mining the 12-block PoW phase per test. `ChainDatabase.test.ts` is still the slowest file (33.5 s against 31.1 s, on a loaded machine), so the new tests don't set the suite's wall time.
