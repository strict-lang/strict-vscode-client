import * as fs from 'fs';
import * as path from 'path';
import { normalizeFsPath } from './paths';
import { parseType, strictFiles, strictFilesAsync, StrictType } from './strictIndex';

const rescanMs = 30000;

/** The parsed types of all .strict files in folders. The first call and one after a file came or went scans them, a changed file is
 * only read again itself. Folders nobody watches (the Strict folder) are scanned in the background when the last scan is old. */
export class TypeFiles {
	private readonly parsed = new Map<string, { modified: number; type: StrictType }>();
	private all: StrictType[] | undefined;
	private scanned = 0;
	/** Grows with every change of the types. */
	public revision = 0;

	constructor(private readonly folders: () => string[]) {}

	public types(): StrictType[] {
		if (!this.all) {
			this.show(this.unique(this.folders().flatMap(strictFiles)).flatMap((file) => this.parse(file, modifiedAt(file)) ?? []));
		} else if (Date.now() - this.scanned > rescanMs) {
			this.scanned = Date.now();
			void this.rescan();
		}
		return this.all!;
	}

	/** A .strict file came or went. */
	public reset(): void {
		this.all = undefined;
	}

	public changed(file: string): void {
		const index = this.all?.findIndex((type) => normalizeFsPath(type.file) === normalizeFsPath(file)) ?? -1;
		const type = index < 0 ? undefined : this.parse(this.all![index].file, modifiedAt(file));
		if (!type) {
			this.reset();
		} else if (type !== this.all![index]) {
			this.revision++;
			this.all = this.all!.map((other, position) => position === index ? type : other);
		}
	}

	private show(types: StrictType[]): void {
		this.revision++;
		this.all = types;
		this.scanned = Date.now();
	}

	/** Shows new types only when something changed and nothing else did meanwhile, other callers cache by the array. */
	private async rescan(): Promise<void> {
		const revision = this.revision;
		const files = this.unique((await Promise.all(this.folders().map(strictFilesAsync))).flat());
		const types: StrictType[] = [];
		for (let start = 0; start < files.length; start += 100) {
			const next = files.slice(start, start + 100);
			const modified = await Promise.all(next.map((file) => fs.promises.stat(file).then((stat) => stat.mtimeMs, () => undefined)));
			types.push(...next.flatMap((file, index) => this.parse(file, modified[index]) ?? []));
		}
		const all = this.all;
		if (all && revision === this.revision && (types.length !== all.length || types.some((type, index) => type !== all[index]))) {
			this.show(types);
		}
	}

	private unique(files: string[]): string[] {
		return [...new Map(files.map((file) => [normalizeFsPath(file), file])).values()];
	}

	private parse(file: string, modified: number | undefined): StrictType | undefined {
		if (modified === undefined) {
			return undefined;
		}
		const cached = this.parsed.get(file);
		if (cached?.modified === modified) {
			return cached.type;
		}
		try {
			const type = parseType(file, fs.readFileSync(file, 'utf8'));
			this.parsed.set(file, { modified, type });
			return type;
		} catch {
			return undefined;
		}
	}
}

function modifiedAt(file: string): number | undefined {
	return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
}
