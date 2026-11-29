// Regression tests for the attack scenarios in the assessments in tasks/ (the first in
// assessment-2026-11-23.md). Each asserts the desired behaviour; open scenarios are marked
// test.failing until the fixing task lands.
import * as fs from 'fs';
import * as path from 'path';
import { Block } from '../../blockchain/Block.js';
import { Blockchain } from '../../blockchain/Blockchain.js';
import { BlockStore } from '../../blockchain/BlockStore.js';
import { requiredBits } from '../../blockchain/retarget.js';
import { Transaction } from '../../blockchain/Transaction.js';
import type { Wallet } from '../../blockchain/Wallet.js';
import {
	BLOCK_TIME,
	COIN,
	COIN_MATURITY,
	MAX_FUTURE_BLOCK_TIME,
	POS_BLOCK_REWARD,
	POW_BLOCK_REWARD,
	STAKE_MIN_AGE,
	STAKE_TIMESTAMP_GRANULARITY,
} from '../../config.js';
import {
	advanceTime,
	buildStakeBlock,
	extendBranch,
	findStakeBlock,
	finishPowPhase,
	makeTempDir,
	mineBlocks,
	openChain,
	openPosChain,
	openWallet,
	POS_TEST_CUTOFF,
	removeTempDir,
	resealStakeBlock,
	solve,
	stakeBlocks,
	useTestClock,
} from './helpers.js';

describe('Consensus attacks', () => {
	let dir: string;

	beforeEach(() => {
		process.env.NODE_ENV = 'test';
		useTestClock();
		dir = makeTempDir();
	});

	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
		removeTempDir(dir);
	});

	/** Write `block` to the block files behind the chain's back (closed), as an earlier version or a stop before the database commit leaves it. */
	function storeBehindTheChain(chain: Blockchain, block: Block): void {
		chain.close();
		const store = new BlockStore(path.join(dir, 'blocks'));
		store.append(block);
		store.close();
	}

	// F-004 — fixed by TASK-0005
	describe('spending a victim output (F-004)', () => {
		async function victimUtxoSpend(): Promise<{ chain: Blockchain; tx: Transaction; victim: Wallet; attacker: Wallet }> {
			const victim = openWallet(dir, 'victim');
			const attacker = openWallet(dir, 'attacker');
			const chain = openChain(dir);
			await mineBlocks(chain, victim.address, COIN_MATURITY + 2);
			const utxo = chain.getUTXOs(victim.address)[0];
			const tx = new Transaction(
				[{ previousTx: utxo.txHash, outputIndex: utxo.outputIndex, publicKey: '', signature: '' }],
				[{ address: attacker.address, amount: utxo.output.amount }],
			);
			return { chain, tx, victim, attacker };
		}

		test('should reject a spend signed with another wallet key', async () => {
			const { chain, tx, attacker } = await victimUtxoSpend();
			attacker.signTransaction(tx); // valid signature, but not by the output owner

			await expect(chain.addTransaction(tx)).rejects.toThrow(
				'input public key does not own the spent output',
			);
		});

		test('should reject a forged signature under the victim public key', async () => {
			const { chain, tx, victim } = await victimUtxoSpend();
			tx.inputs[0].publicKey = victim.publicKey.toString('hex');
			tx.inputs[0].signature = 'aa'.repeat(64);

			await expect(chain.addTransaction(tx)).rejects.toThrow('invalid input signature');
		});
	});

	// F-005 — fixed by TASK-0006
	test('should reject a block that spends a non-existent output', async () => {
		const attacker = openWallet(dir, 'attacker');
		const chain = openChain(dir);
		await mineBlocks(chain, attacker.address, 1);

		advanceTime(BLOCK_TIME * 1000);
		const coinbase = Transaction.coinbase(attacker.address, POW_BLOCK_REWARD, chain.getChain().length);
		const fromNothing = new Transaction(
			[{ previousTx: 'aa'.repeat(32), outputIndex: 0, publicKey: '', signature: '' }],
			[{ address: attacker.address, amount: 1_000_000n * POW_BLOCK_REWARD }],
		);
		attacker.signTransaction(fromNothing); // validly signed; the spent output doesn't exist
		const block = solve(
			new Block(
				Date.now(),
				[coinbase, fromNothing],
				chain.getLatestBlock().hash,
				0,
				chain.getRequiredBits(),
				chain.getChain().length,
			),
		);

		await expect(chain.addMinedBlock(block)).rejects.toThrow(
			'transaction 1: input references a missing or spent output',
		);
		expect(chain.getBalance(attacker.address)).toBe(POW_BLOCK_REWARD);
	});

	// F-006 — fixed by TASK-0009/TASK-0011: no node-local stake state; the stake modifier is
	// derived from the chain, so a restarted node validates the next PoS block
	test('should rebuild PoS state from the chain after a restart', async () => {
		const staker = openWallet(dir, 'staker');
		const chain = openPosChain(dir);
		await finishPowPhase(chain, staker.address);
		await stakeBlocks(chain, staker, 3);

		const restarted = openPosChain(dir);
		expect(restarted.getStakeModifier()).toBe(chain.getStakeModifier());
		const next = findStakeBlock(chain, staker);
		await expect(restarted.addMinedBlock(next)).resolves.toBe('connected');
	});

	// F-007 — fixed by TASK-0009: coinstakes never enter the mempool, and a block classified as
	// PoS (coinstake at tx[1]) is rejected in the PoW phase
	test('should not let a coinstake turn a PoW-phase block into a PoS block', async () => {
		const staker = openWallet(dir, 'staker');
		const chain = openChain(dir);
		await mineBlocks(chain, staker.address, COIN_MATURITY + 2);
		const utxo = chain.getUTXOs(staker.address)[0];
		const coinstakeShaped = new Transaction(
			[{ previousTx: utxo.txHash, outputIndex: utxo.outputIndex, publicKey: '', signature: '' }],
			[
				{ address: staker.address, amount: 0n },
				{ address: staker.address, amount: utxo.output.amount },
			],
		);
		staker.signTransaction(coinstakeShaped);

		await expect(chain.addTransaction(coinstakeShaped)).rejects.toThrow(
			'coinstake transactions are only valid in blocks',
		);

		advanceTime(BLOCK_TIME * 1000);
		const height = chain.getChain().length;
		const block = new Block(
			Date.now(),
			[Transaction.coinbase(staker.address, POS_BLOCK_REWARD, height), coinstakeShaped],
			chain.getLatestBlock().hash,
			0,
			chain.getRequiredBits(true),
			height,
		);
		block.signature = staker.signDigest(Buffer.from(block.hash, 'hex')); // signed like a PoS block
		expect(block.isProofOfStake()).toBe(true);
		await expect(chain.addMinedBlock(block)).rejects.toThrow('PoS blocks not accepted before block');
	});

	// F-009 — closed by TASK-0006 (coinstakes go through the same input checks as other txs)
	test('should reject a coinstake that pays out more than its inputs', async () => {
		const staker = openWallet(dir, 'staker');
		const chain = openPosChain(dir);
		await finishPowPhase(chain, staker.address);
		const block = findStakeBlock(chain, staker);
		const coinstake = block.transactions[1];
		coinstake.outputs[1].amount += 1_000n * POW_BLOCK_REWARD;
		staker.signTransaction(coinstake); // validly signed, but outputs exceed inputs
		block.hash = block.calculateHash();
		block.signature = staker.signDigest(Buffer.from(block.hash, 'hex'));

		await expect(chain.addMinedBlock(block)).rejects.toThrow('output amounts exceed input amounts');
	});

	// F-021 — fixed by TASK-0025: stake age was measured from the timestamp of the transaction that
	// created the output, which its creator chooses. A miner backdated its coinbase and staked it
	// long before STAKE_MIN_AGE had passed. Age now counts from the creating block's time.
	test('should measure stake age from block time, not a timestamp the creator chose', async () => {
		const attacker = openWallet(dir, 'attacker');
		const honest = openWallet(dir, 'honest');
		const options = { powCutoffBlock: 30 }; // default minStakeAge: STAKE_MIN_AGE (8 h)
		const chain = openChain(dir, options);

		// Block 1: the attacker's coinbase claims timestamp 0
		advanceTime(BLOCK_TIME * 1000);
		const template = chain.createBlockTemplate(attacker.address, Date.now());
		const backdated = Transaction.coinbase(attacker.address, POW_BLOCK_REWARD, 1, 0);
		await chain.addMinedBlock(
			solve(new Block(template.timestamp, [backdated], template.previousHash, 0, template.bits, 1)),
		);
		await mineBlocks(chain, honest.address, 29); // about 15 minutes, far below 8 hours

		// A producer that ignores stake age builds the block; the chain must refuse it
		const producer = openChain(dir, { ...options, minStakeAge: 0 });
		const block = findStakeBlock(producer, attacker);
		await expect(chain.addMinedBlock(block)).rejects.toThrow('too young to stake');
	});

	// F-036 — fixed by TASK-0057: the block hash doesn't cover the PoS block signature, a
	// signature added to a PoW block, or a repeated last transaction (odd merkle levels repeat
	// their last node), so a changed copy has an honest block's hash. A copy that arrived first
	// was stored, failed when its branch activated, and got that hash marked invalid for good.
	describe('changed copies of honest blocks (F-036)', () => {
		const peerDirs: string[] = [];

		afterEach(() => {
			peerDirs.splice(0).forEach(removeTempDir);
		});

		/** The block as a peer would receive it: through the JSON wire form. */
		const wire = (block: Block) => Block.fromJSON(JSON.parse(JSON.stringify(block)));

		/** A copy signed by a key that didn't stake it (PoS), or with a signature at all (PoW). */
		const signedByAnother = (block: Block) => {
			const copy = wire(block);
			copy.signature = openWallet(dir, 'other').signDigest(Buffer.from(copy.hash, 'hex'));
			return copy;
		};

		/** A copy with its last transaction twice: same merkle root, so the same hash. */
		const lastTransactionTwice = (block: Block) => {
			const copy = wire(block);
			copy.transactions.push(copy.transactions[copy.transactions.length - 1]);
			expect(copy.calculateHash()).toBe(block.hash);
			return copy;
		};

		/**
		 * A node and a peer at the same tip. `next` builds the next block on a chain's tip (not
		 * added), with payments so that it has three transactions: a copy can repeat the last.
		 */
		async function nodeAndPeer(kind: 'PoS' | 'PoW') {
			const miner = openWallet(dir, 'miner');
			const payer = openWallet(dir, 'payer');
			const payee = openWallet(dir, 'payee').address;
			const open = (at: string) => (kind === 'PoS' ? openPosChain(at) : openChain(at));
			const node = open(dir);
			if (kind === 'PoS') {
				await mineBlocks(node, payer.address, 1);
				await mineBlocks(node, miner.address, POS_TEST_CUTOFF - 1);
				advanceTime((STAKE_MIN_AGE + 60) * 1000);
			} else {
				await mineBlocks(node, payer.address, COIN_MATURITY + 2);
			}
			const peerDir = makeTempDir();
			peerDirs.push(peerDir);
			const peer = open(peerDir);
			await peer.addBlocks(node.getChain().slice(1));

			const next = async (chain: Blockchain): Promise<Block> => {
				for (let i = 0; i < (kind === 'PoS' ? 1 : 2); i++) {
					await chain.addTransaction(chain.createPayment(payer, [{ address: payee, amount: COIN }]).transaction);
				}
				if (kind === 'PoS') return findStakeBlock(chain, miner);
				advanceTime(BLOCK_TIME * 1000);
				return solve(chain.createBlockTemplate(miner.address));
			};
			return { node, peer, next, reopen: () => open(dir) };
		}

		/**
		 * Each block of the peer's branch reaches the node after a changed copy of it: as a side
		 * block, as the block that reorganizes the node, in a sync batch, and extending the tip.
		 * Returns the tip of the restarted node and of the peer's branch.
		 */
		async function copiesFirst(
			kind: 'PoS' | 'PoW',
			change: (block: Block) => Block,
			reason: string,
		): Promise<{ restartedTip: string; branchTip: string }> {
			const { node, peer, next, reopen } = await nodeAndPeer(kind);
			// Two blocks on the same parent: the node takes the tie-break winner, the peer the loser
			const a = await next(node);
			advanceTime(STAKE_TIMESTAMP_GRANULARITY); // so that the peer's block differs
			const b = await next(peer);
			const rank = (block: Block) => [Blockchain.tieBreak(block), block.hash].join(); // equal work
			const [winner, loser] = rank(a) < rank(b) ? [a, b] : [b, a];
			await node.addMinedBlock(winner);
			await peer.addMinedBlock(loser);
			const branch = [loser];
			for (let i = 0; i < 3; i++) {
				branch.push(await next(peer));
				await peer.addMinedBlock(branch[branch.length - 1]);
			}
			const [sideBlock, reorgBlock, batchBlock, tipBlock] = branch;

			await expect(node.addMinedBlock(change(sideBlock))).rejects.toThrow(reason);
			await expect(node.addMinedBlock(sideBlock)).resolves.toBe('side');

			await expect(node.addMinedBlock(change(reorgBlock))).rejects.toThrow(reason);
			await expect(node.addMinedBlock(reorgBlock)).resolves.toBe('reorganized');

			expect((await node.addBlocks([change(batchBlock)])).rejected?.message).toContain(reason);
			await expect(node.addBlocks([batchBlock])).resolves.toEqual({ added: 1, rejected: undefined });

			await expect(node.addMinedBlock(change(tipBlock))).rejects.toThrow(reason);
			await expect(node.addMinedBlock(tipBlock)).resolves.toBe('connected');

			node.close();
			return { restartedTip: reopen().getLatestBlock().hash, branchTip: tipBlock.hash };
		}

		test('should take a PoS block after a copy signed by another key', async () => {
			const { restartedTip, branchTip } = await copiesFirst('PoS', signedByAnother, 'invalid block signature');
			expect(restartedTip).toBe(branchTip);
		});

		test('should take a PoW block after a copy that carries a signature', async () => {
			const { restartedTip, branchTip } = await copiesFirst('PoW', signedByAnother, 'PoW blocks must not carry a block signature');
			expect(restartedTip).toBe(branchTip);
		});

		test('should take a PoS block after a copy with its last transaction twice', async () => {
			const { restartedTip, branchTip } = await copiesFirst('PoS', lastTransactionTwice, 'block contains the same transaction twice');
			expect(restartedTip).toBe(branchTip);
		});

		test('should take a PoW block after a copy with its last transaction twice', async () => {
			const { restartedTip, branchTip } = await copiesFirst('PoW', lastTransactionTwice, 'block contains the same transaction twice');
			expect(restartedTip).toBe(branchTip);
		});

		test('should skip a copy an earlier version stored, so the real block still gets in', async () => {
			const miner = openWallet(dir, 'miner');
			const chain = openChain(dir);
			await mineBlocks(chain, miner.address, 2);
			advanceTime(BLOCK_TIME * 1000);
			const block = solve(chain.createBlockTemplate(miner.address));
			storeBehindTheChain(chain, signedByAnother(block));

			const warnings = jest.spyOn(console, 'error').mockImplementation(() => {});
			const reopened = openChain(dir);
			expect(warnings).toHaveBeenCalledWith(expect.stringContaining(`skipping unusable stored block ${block.hash.slice(0, 16)}`));
			await expect(reopened.addMinedBlock(block)).resolves.toBe('connected');
		});
	});

	// F-041 — fixed by TASK-0057: "too far in the future" was checked only when a block
	// connected, so a future-dated side block was stored, failed when its branch activated and
	// was marked invalid for good, and its descendants were refused as children of an invalid
	// block. A node whose clock was a little ahead accepted the same branch.
	describe('blocks dated ahead of the clock (F-041)', () => {
		test('should refuse a block dated too far ahead without marking it, and take it once its time comes', async () => {
			const miner = openWallet(dir, 'miner');
			const chain = openChain(dir);
			await mineBlocks(chain, miner.address, 2);
			const base = chain.getChain().slice(0, 2); // genesis and block 1
			const ahead = Date.now() + MAX_FUTURE_BLOCK_TIME + 60_000;
			const early = solve(
				new Block(ahead, [Transaction.coinbase(miner.address, POW_BLOCK_REWARD, 2, ahead)], base[1].hash, 0, requiredBits(base, 2, false), 2),
			);
			const [, , , child, grandchild] = extendBranch([...base, early], miner.address, 2);

			await expect(chain.addMinedBlock(early)).rejects.toThrow('block timestamp too far in the future');
			await expect(chain.addMinedBlock(child)).rejects.toThrow('unknown parent block');
			await expect(chain.addMinedBlock(grandchild)).rejects.toThrow('unknown parent block');
			expect(chain.hasBlock(early.hash)).toBe(false);

			advanceTime(3 * 60_000);
			await expect(chain.addBlocks([early, child, grandchild])).resolves.toEqual({ added: 3, rejected: undefined });
			expect(chain.getLatestBlock().hash).toBe(grandchild.hash);
		});

		test('should leave a stored block ahead of a clock that went back unmarked, and connect it later', async () => {
			const miner = openWallet(dir, 'miner');
			const chain = openChain(dir);
			await mineBlocks(chain, miner.address, 2);
			const tip = chain.getLatestBlock().hash;
			advanceTime(BLOCK_TIME * 1000);
			const block = solve(chain.createBlockTemplate(miner.address));
			storeBehindTheChain(chain, block); // stored, not yet in the chain database

			const warnings = jest.spyOn(console, 'error').mockImplementation(() => {});
			jest.setSystemTime(block.timestamp - MAX_FUTURE_BLOCK_TIME - 60_000); // the clock went back
			const behind = openChain(dir);
			expect(behind.getLatestBlock().hash).toBe(tip);
			expect(warnings).toHaveBeenCalledWith(
				expect.stringContaining('stored block not connected: block 3: block timestamp too far in the future'),
			);
			behind.close();

			jest.setSystemTime(block.timestamp);
			expect(openChain(dir).getLatestBlock().hash).toBe(block.hash);
		});
	});

	// F-037 — fixed by TASK-0058: a side block was stored after checking only its size, type,
	// proof of work and target. Junk PoS blocks filled every node's disk (and were relayed), and a
	// branch of blocks dated 1 ms apart claimed more work than the real chain, because its target
	// came from its own unchecked timestamps; the node disconnected the real blocks before the
	// first fake one failed. Side blocks are now validated on their branch before they are stored.
	describe('junk side blocks (F-037)', () => {
		const peerDirs: string[] = [];

		afterEach(() => {
			peerDirs.splice(0).forEach(removeTempDir);
		});

		const blockFileBytes = () => {
			const blocks = path.join(dir, 'blocks');
			return fs
				.readdirSync(blocks)
				.filter((name) => /^blk\d{5}\.dat$/.test(name))
				.reduce((total, name) => total + fs.statSync(path.join(blocks, name)).size, 0);
		};

		test('should refuse a PoS side block with a bad timestamp, signature, coinstake, kernel or transaction before storing it', async () => {
			const miner = openWallet(dir, 'miner');
			const other = openWallet(dir, 'other');
			const node = openPosChain(dir);
			await finishPowPhase(node, miner.address);
			const peerDir = makeTempDir();
			peerDirs.push(peerDir);
			const peer = openPosChain(peerDir);
			await peer.addBlocks(node.getChain().slice(1));
			await stakeBlocks(node, miner, 1);
			advanceTime(STAKE_TIMESTAMP_GRANULARITY);
			const sibling = findStakeBlock(peer, miner); // a valid side block for the node

			const changed = (change: (block: Block) => void) => {
				const copy = Block.fromJSON(JSON.parse(JSON.stringify(sibling)));
				change(copy);
				resealStakeBlock(copy, miner);
				return copy;
			};
			const junk: [Block, string][] = [
				[
					changed((block) => {
						block.timestamp += 1000;
						block.transactions[1].timestamp = block.timestamp;
					}),
					'PoS block timestamp must be a multiple',
				],
				[
					Object.assign(Block.fromJSON(JSON.parse(JSON.stringify(sibling))), {
						signature: other.signDigest(Buffer.from(sibling.hash, 'hex')),
					}),
					'invalid block signature',
				],
				[changed((block) => (block.transactions[1].outputs[1].address = other.address)), 'coinstake must return the stake to the kernel owner'],
				[
					changed((block) => (block.transactions[1].inputs[0] = { previousTx: 'ab'.repeat(32), outputIndex: 0, publicKey: '', signature: '' })),
					'kernel input is missing or spent',
				],
				[
					changed((block) => {
						for (let i = 0; i < 20; i++) {
							const fromNothing = new Transaction(
								[{ previousTx: (i + 16).toString(16).padStart(64, '0'), outputIndex: 0, publicKey: '', signature: '' }],
								[{ address: miner.address, amount: COIN }],
								block.timestamp,
							);
							miner.signTransaction(fromNothing);
							block.transactions.push(fromNothing);
						}
					}),
					'transaction 2: input references a missing or spent output',
				],
			];

			const stored = blockFileBytes();
			for (const [block, reason] of junk) {
				await expect(node.addMinedBlock(block)).rejects.toThrow(reason);
				expect(node.hasBlock(block.hash)).toBe(false);
			}
			expect(blockFileBytes()).toBe(stored);
			await expect(node.addMinedBlock(sibling)).resolves.toMatch(/^(side|reorganized)$/);
		});

		test('should not let a branch of fake blocks force a reorganization', async () => {
			const miner = openWallet(dir, 'miner');
			const node = openPosChain(dir);
			await finishPowPhase(node, miner.address);
			const fork = node.getChain();
			const kernel = node.getStakeableUTXOs(miner.addresses(), Date.now())[0];
			await stakeBlocks(node, miner, 5);
			const tip = node.getLatestBlock().hash;

			// Blocks 1 ms apart: by their own timestamps each one's target is about 12% harder
			const fake = [...fork];
			for (let i = 0; i < 20; i++) {
				const parent = fake[fake.length - 1];
				const block = buildStakeBlock(node, miner, kernel, parent.timestamp + 1, parent);
				block.bits = requiredBits(fake, fake.length, true);
				resealStakeBlock(block, miner);
				fake.push(block);
			}
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const disconnects = jest.spyOn(node as any, '_disconnectTip');

			const { added, rejected } = await node.addBlocks(fake.slice(fork.length));
			expect(added).toBe(0);
			expect(rejected?.message).toContain('PoS block timestamp must be a multiple');
			expect(disconnects).not.toHaveBeenCalled();
			expect(node.getLatestBlock().hash).toBe(tip);
		});
	});
});
