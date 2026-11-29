# TASK-0058: Side blocks cost their producer: checked before they are stored or relayed

Status: done
Priority: P1
Size: large
Depends on: TASK-0057
Source: F-037 (reassessment 3, 2026-11-27); "cheap junk side blocks" noted in TASK-0012

## Why

A block that doesn't extend the tip is stored after `_checkSideBlock`. For PoS that checks only transaction count, size, the type for the height and `bits`. The block is appended to `blk*.dat`, recorded in `chain.db` and the block index, never pruned, and relayed to every peer without points (`P2PServer.ts:929-933`). The reproductions showed:
- 20 unsigned 1 MB "PoS" blocks were all stored (+35.7 MB);
- 30 blocks of 720 KB were stored and relayed to a second node (+21.8 MB on each), with no score;
- 73 fake blocks spaced 1 ms apart claimed more work than 149 real ones, because `requiredBits` uses the side branch's own unchecked timestamps. The node disconnected 149 blocks and reconnected 150 before the first fake block failed.

A PoW variant forks off genesis at the PoW limit, at about 96 ms of hashing per block. Each side block also costs an O(height) `_branchTo` walk: measured 5.6 ms at 100,000 blocks and 118 ms at 1,000,000, so a 200-block batch takes about 24 s under the chain lock.

## Scope

- Before storing a side block, check what can be checked from the header chain and the block alone:
  - timestamps: grid, later than the parent, median time past, future limit (the last without an invalid mark, see TASK-0057);
  - the coinstake's shape;
  - the block signature (TASK-0057);
  - transaction structure.

  Check the kernel where its outpoint is in the active UTXO set at or below the fork point. Decide what to do with a kernel created on the side branch itself.
- Bound how far below the tip a new side branch may fork. Relate it to TASK-0062 if that adds a reorganization limit.
- Make the per-block cost of a side block independent of the height: retarget and median-time-past need only the last few headers, not the branch from genesis.
- Relay a side block only once it has passed these checks, or only when its branch has more work. See the open question in the reassessment.
- Score a peer for side blocks that fail these checks.
- Decide whether stored side blocks are ever pruned, and bound what one peer can make the node store.

## Acceptance criteria

- [x] A PoS side block with a bad timestamp, signature, coinstake or (where checkable) kernel is refused before it is stored, and scores its sender.
- [x] A branch of fake blocks can't force a reorganization: its claimed work comes from checked timestamps only.
- [x] Storing a side block costs the same at height 1,000,000 as at 1,000 (measured).
- [x] Junk side blocks aren't relayed.
- [x] Regression tests in `ConsensusAttacks.test.ts` for the disk-fill and fake-work scenarios.
- [x] Honest forks still resolve: same-slot siblings, a partition and its reorganization (e2e).

## Validation

`npm run check`, `npm run smoke`, `npm run e2e`, and `npm run scale` before and after.

## Notes

A kernel that spends an output created on the side branch can't be checked against the active UTXO set. Options: check it when the branch activates (as now), or keep a UTXO view for the branch. The first is enough if the work claimed before activation is bounded by checked timestamps.

## Decisions (2026-11-29)

- **Full validation instead of partial checks.** Checking only the header, the coinstake's shape and kernels found in the active UTXO set leaves the fake-work attack open: a kernel that doesn't exist looks the same as one spent above the fork or created on the branch, and with checked timestamps (one PoS block per 16 s slot) a branch's claimed work still grows about 6% a block. So a side block is validated in full on its branch before it is stored, kernels created on the branch included.
- **Reorganization depth: 500 blocks** (owner). `MAX_REORG_DEPTH`; `BlockchainOptions.maxReorgDepth` for tests. It is the depth-limit half of TASK-0062. `PROTOCOL_VERSION` 4, so nodes with and without the limit don't mix.
- **Relay only blocks that become the tip** (owner). A stored side block isn't relayed; a branch that wins spreads from the nodes it wins at.
- **No pruning of side blocks.** A stored side block is now a valid block, so a peer can make a node store only blocks that cost a kernel hit or proof of work. One kernel hit can still produce any number of valid variants: TASK-0072.

## Outcome

**Side blocks are validated before they are stored**
- `_checkSideBlock` keeps the checks that need only the block (commitment and clock from TASK-0057, size, type for the height, proof of work), then runs `_connectBlock` against `_branchState(parent)`: every rule a block extending the tip meets, against its own branch. That covers timestamps (median time past, grid, later than the parent), the target from the branch's checked headers, the coinstake, kernel, signature and transactions, and the coinbase reward.
- `_branchState` walks from the parent to the fork (the branch's length), refuses a fork deeper than `maxReorgDepth`, and builds the state at the fork. It then validates the branch's stored blocks on it again, and caches the result while the branch grows and the active tip stays. A stored block that fails (one an earlier version stored unchecked) is marked invalid, as activating it would.
- `branch.ts`: `BranchUtxos` gives the outputs at the fork: the active set's outputs created at or below the fork, plus those the active blocks above it spent (their undo data, read on the first lookup that needs it, at most 500 rows), then the branch's own changes. `alongBranch` gives headers and stake modifiers by height without copying the active chain. `ConnectContext.utxos` is a `UtxoView`, which `UtxoSet` and `BranchUtxos` both satisfy.
- `_activateBranch` refuses a fork deeper than the limit too (an `UncommittedError`, so startup passes over it). P2P doesn't score that rejection: it logs `Not following a peer whose chain forks too deep` as a warning, since the operator has to act (README, "Node Stays on Its Own Chain").
- P2P relays a block only when it becomes the tip.

**Measured**
- The height-dependent part of storing a side block (the target check), on synthetic header chains: before, 0.026 ms at height 1,000 and 243 ms at height 1,000,000, the walk from genesis; after, 0.0025 ms at both.
- `npm run scale`, now also timing a losing sibling of the tip per batch; before and after run back to back. Side blocks took 0.07 to 0.16 ms before, and 0.13 to 0.28 ms after, flat from 4,000 to 16,000 blocks. Scale runs without difficulty validation, so the old walk never showed there; the new cost is full validation of a coinbase-only block. The rest is unchanged within noise: accept 0.43 to 0.73 ms/block (before 0.60 to 0.95), start 242 ms (255), `--reindex` 6.08 s (6.06), sync 0.39 ms/block (0.37).

**Tests**
- `ConsensusAttacks.test.ts`, F-037 (2): a PoS side block that is off the grid, signed by another key, returns the stake to another address, uses a kernel that doesn't exist, or carries transactions spending nothing is refused and leaves the block files as they were, while the valid sibling is accepted; a branch of 20 fake blocks 1 ms apart is refused at its first block, and nothing is disconnected. Both fail on the code before this change (the junk is stored; four fake blocks are stored before a reorganization attempt).
- `SideBranches.test.ts` (5): a side block with a payment the active chain confirmed above the fork is accepted, and its branch can win; one spending an output created above the fork is refused; after the tip moves, a branch's state is built again with the outputs its stored blocks created; an output the active chain spends after the state was built is still seen; a fork deeper than the limit is refused.
- `PeerPolicy.test.ts` (1): an invalid side block scores its sender 50 and isn't stored; neither it nor a valid losing sibling is relayed.
- `Reorg.test.ts`: the test with an invalid block in a heavier branch now expects it refused on arrival, so the branch never forms.
- Each part was undone once and a test failed (assertions, not compile errors): no validation on the branch, no depth check, outputs created above the fork visible, no undo lookup, a cache kept after the tip moves, stored branch blocks not replayed, side blocks relayed.

**Runs**
- `npm run check`: 39 suites, 435 tests, lint clean.
- `npm run smoke`.
- `npm run e2e`: height 28, 8 PoS blocks (3 staked by C), the partition and its reorganization included.
