// A side branch's state, for validating a block on it before it is stored (TASK-0058): the
// unspent outputs at the branch's tip, built over the active chain's without copying it.
import { outpointKey, type UTXO } from './UtxoSet.js';

/** What block validation reads and changes of an output set (`UtxoSet` and `BranchUtxos`). */
export interface UtxoView {
	get(txHash: string, outputIndex: number): UTXO | undefined;
	add(utxo: UTXO): void;
	remove(txHash: string, outputIndex: number): UTXO | undefined;
}

/**
 * Unspent outputs along a side branch. At the fork point (the last block the branch shares with
 * the active chain) they are the active set's outputs created at or below the fork, plus those
 * the active blocks above the fork spent (from their undo data, loaded on the first lookup that
 * needs it); the branch's own blocks then add and spend outputs on top. The active set and chain
 * must not change while it is used: callers drop it when the tip moves.
 */
export class BranchUtxos implements UtxoView {
	private readonly _created = new Map<string, UTXO>(); // created on the branch, unspent on it
	private readonly _spent = new Set<string>(); // outputs of the fork point spent on the branch
	private _spentAboveFork?: Map<string, UTXO>;

	constructor(
		private readonly _active: Pick<UtxoView, 'get'>,
		private readonly _forkHeight: number,
		private readonly _loadSpentAboveFork: () => UTXO[], // undo data of the active blocks above the fork
	) {}

	get(txHash: string, outputIndex: number): UTXO | undefined {
		const key = outpointKey(txHash, outputIndex);
		const created = this._created.get(key);
		if (created) return created;
		return this._spent.has(key) ? undefined : this._atFork(txHash, outputIndex, key);
	}

	add(utxo: UTXO): void {
		this._created.set(outpointKey(utxo.txHash, utxo.outputIndex), utxo);
	}

	remove(txHash: string, outputIndex: number): UTXO | undefined {
		const key = outpointKey(txHash, outputIndex);
		const created = this._created.get(key);
		if (created) {
			this._created.delete(key);
			return created;
		}
		if (this._spent.has(key)) return undefined;
		const utxo = this._atFork(txHash, outputIndex, key);
		if (utxo) this._spent.add(key);
		return utxo;
	}

	/** The output if it was unspent at the fork point. */
	private _atFork(txHash: string, outputIndex: number, key: string): UTXO | undefined {
		const unspent = this._active.get(txHash, outputIndex);
		if (unspent) return unspent.blockIndex <= this._forkHeight ? unspent : undefined;
		this._spentAboveFork ??= new Map(this._loadSpentAboveFork().map((utxo) => [outpointKey(utxo.txHash, utxo.outputIndex), utxo]));
		const spent = this._spentAboveFork.get(key);
		return spent && spent.blockIndex <= this._forkHeight ? spent : undefined;
	}
}

/**
 * Items by height along a branch without copying the active chain: `active` up to and including
 * `forkHeight`, then `above`, which the caller extends. Reads `length` and indices only; push to
 * `above`, not to the view.
 */
export function alongBranch<T>(active: readonly T[], forkHeight: number, above: readonly T[]): readonly T[] {
	return new Proxy(above, {
		get(target, property, receiver) {
			if (property === 'length') return forkHeight + 1 + target.length;
			if (typeof property === 'string' && /^\d+$/.test(property)) {
				const height = Number(property);
				return height <= forkHeight ? active[height] : target[height - forkHeight - 1];
			}
			return Reflect.get(target, property, receiver) as unknown;
		},
	});
}
