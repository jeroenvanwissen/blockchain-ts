// Side blocks are validated on their branch before they are stored (TASK-0058): through
// _connectBlock against the branch's state at the fork, built from the active outputs and the
// undo data of the active blocks above the fork, without copying the chain.
import { Block } from '../../blockchain/Block.js';
import type { Blockchain } from '../../blockchain/Blockchain.js';
import { requiredBits } from '../../blockchain/retarget.js';
import { Transaction } from '../../blockchain/Transaction.js';
import type { UTXO } from '../../blockchain/UtxoSet.js';
import type { Wallet } from '../../blockchain/Wallet.js';
import { BLOCK_TIME, COIN_MATURITY, POW_BLOCK_REWARD } from '../../config.js';
import { makeTempDir, mineBlocks, openChain, openWallet, removeTempDir, useTestClock } from './helpers.js';

const SPACING = BLOCK_TIME * 1000;

/** A solved PoW block on top of `branch` (which may be a side branch) with `txs` (no fees). */
function blockOn(branch: Block[], miner: Wallet, txs: Transaction[] = []): Block {
	const parent = branch[branch.length - 1];
	const height = branch.length;
	const timestamp = parent.timestamp + SPACING;
	const block = new Block(
		timestamp,
		[Transaction.coinbase(miner.address, POW_BLOCK_REWARD, height, timestamp), ...txs],
		parent.hash,
		0,
		requiredBits(branch, height, false),
		height,
	);
	block.solve();
	return block;
}

/** `utxo` spent whole to `to`, signed by its owner. */
function spend(utxo: Pick<UTXO, 'txHash' | 'outputIndex' | 'output'>, owner: Wallet, to: string, timestamp = Date.now()): Transaction {
	const tx = new Transaction(
		[{ previousTx: utxo.txHash, outputIndex: utxo.outputIndex, publicKey: '', signature: '' }],
		[{ address: to, amount: utxo.output.amount }],
		timestamp,
	);
	owner.signTransaction(tx);
	return tx;
}

describe('Side branches validated before they are stored', () => {
	let dir: string;
	let a: Wallet;
	let b: Wallet;
	let chain: Blockchain;
	let fork: Block[]; // genesis to block COIN_MATURITY + 2, shared by both branches
	let pay: Transaction; // a's first mature coinbase, paid to b

	beforeEach(async () => {
		process.env.NODE_ENV = 'test';
		useTestClock();
		jest.spyOn(console, 'log').mockImplementation(() => {});
		dir = makeTempDir();
		a = openWallet(dir, 'a');
		b = openWallet(dir, 'b');
		chain = openChain(dir);
		await mineBlocks(chain, a.address, COIN_MATURITY + 2);
		fork = chain.getChain();
		pay = spend(chain.getUTXOs(a.address)[0], a, b.address);
	});

	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
		removeTempDir(dir);
	});

	it('should take a side block that spends an output the active chain spent above the fork', async () => {
		const active = blockOn(fork, a, [pay]);
		await chain.addMinedBlock(active);
		await chain.addMinedBlock(blockOn([...fork, active], a));

		// The same payment on the other branch: its input was unspent at the fork (undo data)
		const side = blockOn(fork, b, [pay]);
		await expect(chain.addMinedBlock(side)).resolves.toBe('side');
		const next = blockOn([...fork, side], b);
		const last = blockOn([...fork, side, next], b);
		await expect(chain.addBlocks([next, last])).resolves.toEqual({ added: 2, rejected: undefined });
		expect(chain.getLatestBlock().hash).toBe(last.hash);
		expect(chain.isChainValid()).toBe(true);
	});

	it('should refuse a side block that spends an output created above the fork', async () => {
		const active = blockOn(fork, a, [pay]);
		await chain.addMinedBlock(active);
		await chain.addMinedBlock(blockOn([...fork, active], a));
		const forward = spend({ txHash: pay.calculateHash(), outputIndex: 0, output: pay.outputs[0] }, b, a.address);

		// The payment's output exists only on the active branch
		const side = blockOn(fork, b, [forward]);
		await expect(chain.addMinedBlock(side)).rejects.toThrow('transaction 1: input references a missing or spent output');
		expect(chain.hasBlock(side.hash)).toBe(false);
	});

	it('should validate on a side branch again after the tip moved, with the outputs its blocks created', async () => {
		const side = blockOn(fork, b, [pay]);
		await mineBlocks(chain, a.address, 2); // the tip moves off the fork: the side block has less work
		await expect(chain.addMinedBlock(side)).resolves.toBe('side');
		await mineBlocks(chain, a.address, 2); // and moves on: the branch state is built again

		const paid = { txHash: pay.calculateHash(), outputIndex: 0, output: pay.outputs[0] };
		const missing = { txHash: 'ab'.repeat(32), outputIndex: 0, output: pay.outputs[0] };
		const at = side.timestamp; // the next block's transactions mustn't be dated after it
		await expect(chain.addMinedBlock(blockOn([...fork, side], b, [spend(missing, b, a.address, at)]))).rejects.toThrow(
			'transaction 1: input references a missing or spent output',
		);
		await expect(chain.addMinedBlock(blockOn([...fork, side], b, [spend(paid, b, a.address, at)]))).resolves.toBe('side');
	});

	it('should see an output the active chain spends after the branch state was built', async () => {
		const [, second] = chain.getUTXOs(a.address);
		const active = [...fork, blockOn(fork, a, [pay])];
		await chain.addMinedBlock(active[active.length - 1]);
		active.push(blockOn(active, a));
		await chain.addMinedBlock(active[active.length - 1]);
		const side = blockOn(fork, b, [pay]); // its state reads the undo data of the active blocks
		await expect(chain.addMinedBlock(side)).resolves.toBe('side');

		// The active chain now spends another output that was unspent at the fork
		const paySecond = spend(second, a, b.address, side.timestamp);
		active.push(blockOn(active, a, [paySecond]));
		await chain.addMinedBlock(active[active.length - 1]);

		await expect(chain.addMinedBlock(blockOn([...fork, side], b, [paySecond]))).resolves.toBe('side');
	});

	it('should refuse a branch that forks more than maxReorgDepth below the tip', async () => {
		const shallow = openChain(makeTempDir(), { maxReorgDepth: 2 });
		try {
			await shallow.addBlocks(fork.slice(1));
			const tipHeight = fork.length - 1;
			await expect(shallow.addMinedBlock(blockOn(fork.slice(0, tipHeight - 2), b))).rejects.toThrow(
				`branch forks 3 blocks below the tip (limit 2)`,
			);
			await expect(shallow.addMinedBlock(blockOn(fork.slice(0, tipHeight - 1), b))).resolves.toBe('side');
		} finally {
			shallow.close();
		}
	});
});
