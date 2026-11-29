# TASK-0057: A block is marked invalid only for content its hash commits to, never for the clock

Status: done
Priority: P1
Size: medium
Depends on: TASK-0056
Source: F-036, F-041 (reassessment 3, 2026-11-27)

## Why

Blocks are marked invalid by hash (`Blockchain._activateBranch`, `markInvalid`), and the mark is permanent. Two kinds of failure don't say anything about the block that hash names:

- **Content the hash doesn't cover (F-036).** The PoS block signature isn't hashed (`Block.ts:50`, `:201`). A block with its last transaction duplicated has the same merkle root, so the same hash (`Block.ts:17-29`). A relayed copy with a junk signature or a duplicated transaction is stored as a side block (`_checkSideBlock` checks neither). When its branch activates, the copy fails, and the real block's hash is marked invalid. The real block is then refused as `block already known`, its children score +50 each, and the node stays on the losing branch and bans honest peers. This was reproduced for the PoS signature, the duplicated transaction and a signature added to a PoW block, and it survives restart and `--reindex`. A copy that extends the tip is rejected, but its hash stays in P2P's seen-cache, so the real block is ignored until the next sync.
- **The clock (F-041).** "Block timestamp too far in the future" is checked in `_connectBlock` against `Date.now()`. A future-dated side block fails when its branch activates, and is marked invalid for good. A node that saw it later accepts it, so slightly different clocks split nodes, contrary to AGENTS.md.

## Scope

- Reject, before a block is stored on any path:
  - a PoS block whose signature doesn't verify against the kernel input's public key;
  - a PoW block that carries a signature;
  - a block with a duplicated transaction (txid or witness hash).

  These need no chain context.
- Don't cache "invalid" for a block that is only too far in the future. Refuse it (benign, as now) without storing it or marking it, so it is accepted when it is no longer too new. Check the future limit before storing, on the side path too.
- P2P: don't let a rejected copy keep the real block out. Mark a block seen only once it is accepted, or key the seen-cache on something that covers the signature.
- Keep the guarantee that a StorageError never marks a block invalid.

## Acceptance criteria

- [x] A copy of an honest block with a junk signature, sent first, is rejected; the real block is then accepted on every path (extending the tip, side branch, reorganization, sync batch). PoS and PoW.
- [x] The same for a copy with its last transaction duplicated.
- [x] A block too far in the future is refused without an invalid mark, and accepted (with its descendants) once the clock has passed it; its descendants don't score.
- [x] Regression tests for the three scenarios in `ConsensusAttacks.test.ts`.
- [x] AGENTS.md describes the rule: invalid marks only for failures of content the hash commits to.

## Validation

`npm run check`, `npm run smoke`, `npm run e2e` (consensus and P2P change).

## Notes

Bitcoin Core handles the duplicated-transaction case by refusing "mutated" blocks without caching them as invalid. The same idea, applied to the signature, also covers the PoS case.

## Outcome

**The rule.** A block is marked invalid only when it fails on content its hash commits to. Two checks throw an `UncommittedError`, which never marks a block:
- `Blockchain._checkCommitted`: the stated hash is the header's, the block signature is right (a PoS block's verifies against the kernel input's public key over the hash; a PoW block carries none), and no transaction is in the block twice (same witness hash). It needs no chain state. The signature checks moved here from `_connectBlock` and `_checkProofOfStake`; `_checkProofOfStake` still checks that the kernel input's key owns the kernel.
- `_checkNotTooNew`: the future-timestamp limit, moved out of `_connectBlock`'s timestamp checks.

`_connectBlock` runs `_checkCommitted` first and `_checkNotTooNew` with the timestamp checks, so a block extending the tip is checked as before. `_checkSideBlock` now runs both before a side block is stored; before, a side block was stored after checking only its size, type, proof of work and target.

**Where the error goes**
- `_activateBranch` doesn't mark a block that fails with an `UncommittedError`, and throws the error on as one. Otherwise the branch is handled as before (the valid part stays if it beats the replaced chain).
- Startup: `_activateBest` passes over a branch refused that way until the next start; without that it would pick the same branch forever. This only happens for blocks stored before the clock went back, or by an earlier version. The log says `stored block not connected` instead of `invalid stored block`.
- The startup scan (`_addStoredBlock`) skips a stored block that fails `_checkCommitted`, as it skips other unusable blocks. A node that stored a changed copy before this version gets rid of it with `--reindex`: the rebuild skips the copy, and the real block can arrive again.
- P2P: a block is no longer marked seen before it is accepted. A known block is recognised by the block index (`hasBlock`), which only accepted blocks enter, so the seen-cache now holds transactions only. A rejected copy no longer keeps the real block out until the next sync.
- Scoring is unchanged: a changed copy scores 50 for its sender (no honest node stores or relays one now), and "too far in the future" stays benign. Descendants of a refused future block now get "unknown parent block", which is benign, instead of "parent block is invalid".

No consensus rule changed (a block with a transaction twice already failed as a double spend), so `PROTOCOL_VERSION` and `CHAIN_DB_VERSION` stay.

**Tests**
- `ConsensusAttacks.test.ts`, F-036 (5): for a PoS block with a copy signed by another key, a PoW block with a copy that carries a signature, and a PoS and a PoW block with a copy holding its last transaction twice (same hash, checked in the test), a peer's branch reaches a node after a changed copy of each block, first: as a side block, as the block that reorganizes the node, in a sync batch, and extending the tip. Each copy is refused, each real block accepted, and the node is on the branch after a restart. Plus: a changed copy in the block files (as an earlier version stored it) is skipped at startup and the real block connects.
- `ConsensusAttacks.test.ts`, F-041 (2): a side block dated past the limit is refused and not stored, its descendants get "unknown parent block", and all three are accepted once the clock has passed it. A stored block ahead of a clock that went back is left unmarked at startup (no endless loop) and connected at the next start with the right clock.
- `PeerPolicy.test.ts` (2): one peer's changed copy is refused (score 50) and another peer's real block is then accepted; a peer sending a future-dated side block and its two descendants isn't scored.
- Changed tests: the F-007 test signs its PoS-shaped block, since the signature is now checked first; a BlockValidation test makes its rejected block with two different transactions spending one output instead of one transaction twice; a P2P unit test's echoed block is now one the chain has.
- Each part of the fix was undone once and a test failed: no `_checkCommitted` on side blocks, no clock check on side blocks, no repeated-transaction check, marking uncommitted failures, no pass-over at startup (the test hangs: the endless loop), keeping changed copies in the scan, marking blocks seen before acceptance in P2P.

**Docs**: AGENTS.md states the rule and where a new field outside the hash needs a check; README's "Suspect chain state" says `--reindex` clears an invalid mark an earlier version left on a valid block.

**Runs**
- `npm run check`: 38 suites, 427 tests, lint clean.
- `npm run smoke` (Node 26).
- `npm run e2e`: height 26, 6 PoS blocks, the partition and reorganization included.
- While checking the new tests, two runs stalled for minutes and then passed. Both happened while the machine was heavily loaded (load average 27 to 34, an editor test watcher re-running the suite on every edit). Twelve timed runs afterwards took 2.3 to 3.5 s each, with CPU time matching wall time, and the stalled run passed without hitting Jest's 5 s test timeout, so the process was held up from outside, not looping.
