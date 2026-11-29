# TASK-0072: Bound the block variants one kernel hit can produce, without splitting nodes

Status: pending
Priority: P2
Size: medium
Depends on: TASK-0058
Source: TASK-0058 outcome (2026-11-29)

## Why

A kernel hit lets its owner sign any number of different blocks for the same parent and slot: vary the transactions or the coinbase, and each variant is a valid block with the same stake. Since TASK-0058 a node validates side blocks before storing them, but it stores every valid variant it is sent, so one kernel hit can still fill a node's disk. The variants aren't relayed (only tip blocks are), so the staker must send them to each node itself, and valid blocks don't score.

Peercoin-style chains refuse a duplicate stake (the same kernel at the same time). Refusing naively splits nodes: a node that saw variant 1 first refuses variant 2, and later refuses the branch built on variant 2 as well, even when that branch has more work, because a sync sends variant 2 first. Those chains keep a duplicate when known blocks build on it. Even then, a staker with two kernel hits can build a variant and a child for each.

## Scope

- Refuse a side block whose stake (kernel outpoint and timestamp) duplicates a known block's, as a benign rejection (an honest peer may be on the other variant), unless a block building on it comes with it (a sync batch) or is known.
- Or cap the stored variants per stake, and accept another only when its branch would have more work.
- Keep what is tracked bounded: stakes of blocks within `MAX_REORG_DEPTH` of the tip.

## Acceptance criteria

- [ ] A staker's 100 variants of one block make a node store a bounded number of them (test).
- [ ] Two nodes that saw different variants converge once one branch gets more work (test).
- [ ] Honest same-slot siblings from different stakers are unaffected (e2e).

## Validation

`npm run check`, `npm run e2e`.

## Notes

In the PoW phase, a valid side block costs the same work as a block on the active chain: at the PoW limit that is cheap. That is inherent to proof of work at a low difficulty and not part of this task.
