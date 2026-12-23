import * as fs from 'fs';
import * as path from 'path';
import { compilerFile } from './paths';

/** An install needs seconds, a strict missing longer is gone and another one is used. */
const replaceMs = 60000;
/** A new strict is used once it stayed the same this long, it may still be written. */
const stableMs = 1000;

/** Follows the strict in use while an install replaces it: runs started in these seconds fail or use another strict. */
export class CompilerWatch {
	/** The folder of the strict in use, it stays while its strict is replaced. */
	public root: string | undefined;
	public isReplaced = false;
	/** Grows with every new strict. */
	public version = 0;
	private stamp: string | undefined;
	private next: { stamp: string | undefined; since: number } | undefined;
	private hasLooked = false;

	constructor(private readonly stampOf = compilerStamp, private readonly now: () => number = Date.now) {}

	/** Looks at the strict in use, found is the folder findStrictRoot chooses now. */
	public look(found: string | undefined): void {
		const stamp = this.root && this.stampOf(this.root);
		if (this.root && stamp === this.stamp) {
			this.next = undefined;
			this.isReplaced = false;
			if (found !== this.root) {
				this.use(found);
			}
			return;
		}
		if (this.root) {
			if (!this.next || this.next.stamp !== stamp) {
				this.next = { stamp, since: this.now() };
			}
			this.isReplaced = this.now() - this.next.since < (stamp ? stableMs : replaceMs);
		}
		if (!this.isReplaced && (found || this.root)) {
			this.use(stamp ? this.root : found);
		}
		this.hasLooked = true;
	}

	/** Uses the strict in root from now on. */
	private use(root: string | undefined): void {
		this.root = root;
		this.stamp = root && this.stampOf(root);
		this.next = undefined;
		this.version += this.hasLooked && root ? 1 : 0;
	}
}

function compilerStamp(root: string): string | undefined {
	const stat = fs.statSync(path.join(root, compilerFile), { throwIfNoEntry: false });
	return stat && `${stat.mtimeMs}:${stat.size}`;
}
