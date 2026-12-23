import * as fs from 'fs';
import * as path from 'path';
import { gitIgnored } from './nativeCompiler';
import { isIgnoredBy, normalizeFsPath } from './paths';
import { inSlices, manyAtOnce } from './slices';
import { isSkipped, parseType, strictFiles, strictFilesAsync, StrictType } from './strictIndex';

const rescanMs = 30000;

/** The parsed types of all .strict files in folders without the ones git ignores (copied packages, artifacts), like Strict. load scans them without blocking the editor (seconds after a restart of the
 * computer), a file that changed, came or went is updated alone. Folders nobody watches (the Strict folder) are scanned in the
 * background again when the last scan is old. */
export class TypeFiles {
	private readonly parsed = new Map<string, { modified: number; type: StrictType }>();
	private all: StrictType[] | undefined;
	private scanned = 0;
	/** What git ignores in folders, unknown before the first scan. */
	private ignored: Set<string> | undefined;
	/** A file came that git may ignore. */
	private hasNew = false;
	/** Grows with every change of the types. */
	public revision = 0;

	constructor(private readonly folders: () => string[], private readonly ignoredIn = gitIgnored) {}

	public types(): StrictType[] {
		if (!this.all) {
			this.show(this.unique(this.folders().flatMap(strictFiles)).flatMap((file) => this.parse(file, modifiedAt(file)) ?? []));
		} else if (Date.now() - this.scanned > rescanMs) {
			this.scanned = Date.now();
			void this.rescan();
		}
		return this.all!;
	}

	/** Scans in the background, the types known until then stay. */
	public load(): Promise<void> {
		this.scanned = Date.now();
		return this.rescan();
	}

	/** file changed, came or went. */
	public changed(file: string): void {
		this.revision++;
		if (!this.all || !this.isListed(file)) {
			return;
		}
		const key = normalizeFsPath(file);
		const known = this.all.find((type) => normalizeFsPath(type.file) === key);
		const type = this.parse(known?.file ?? file, modifiedAt(file));
		this.hasNew ||= !known;
		if (type !== known) {
			const others = this.all.flatMap((other) => other !== known ? [other] : type ? [type] : []);
			this.all = known || !type ? others : [...others, type];
		}
	}

	private show(types: StrictType[]): void {
		this.revision++;
		this.all = types;
		this.scanned = Date.now();
	}

	/** Whether a scan finds file: it is in one of the folders, in no skipped one like obj and not ignored by git. */
	private isListed(file: string): boolean {
		return this.folders().some((folder) => {
			const inside = path.relative(folder, file).split(path.sep);
			return inside[0] !== '..' && !path.isAbsolute(inside[0]) && !inside.slice(0, -1).some(isSkipped);
		}) && !isIgnoredBy(file, this.ignored ?? new Set());
	}

	/** Shows new types only when something changed, other callers cache by the array, and scans again when a file changed meanwhile. */
	private async rescan(): Promise<void> {
		const revision = this.revision;
		const files = await this.listed();
		const types = (await manyAtOnce(files, async (file) => {
			const modified = await fs.promises.stat(file).then((stat) => stat.mtimeMs, () => undefined);
			const isKnown = modified === undefined || this.parsed.get(file)?.modified === modified;
			const text = isKnown ? undefined : await fs.promises.readFile(file, 'utf8').catch(() => undefined);
			return this.parse(file, modified, text) ?? [];
		})).flat();
		if (revision !== this.revision) {
			return this.rescan();
		}
		if (types.length !== this.all?.length || types.some((type, index) => type !== this.all![index])) {
			this.show(types);
		}
	}

	/** Asks git before the first scan and when a file is new, a process for every scan would be too much. */
	private async listed(): Promise<string[]> {
		const isAsked = !this.ignored || this.hasNew;
		const ignored = isAsked ? await this.askIgnored() : this.ignored!;
		const found = await Promise.all(this.folders().map((folder) => strictFilesAsync(folder, ignored)));
		const files = await this.notIgnored(this.unique(found.flat()), ignored);
		return isAsked || files.every((file) => this.parsed.has(file)) ? files : this.notIgnored(files, await this.askIgnored());
	}

	private async askIgnored(): Promise<Set<string>> {
		this.hasNew = false;
		const sets = await Promise.all(this.folders().map((folder) => this.ignoredIn(folder).catch(() => new Set<string>())));
		return this.ignored = new Set(sets.flatMap((set) => [...set]));
	}

	private async notIgnored(files: string[], ignored: Set<string>): Promise<string[]> {
		const kept: string[] = [];
		await inSlices(files, (file) => {
			if (!isIgnoredBy(file, ignored)) {
				kept.push(file);
			}
		});
		return kept;
	}

	private unique(files: string[]): string[] {
		return [...new Map(files.map((file) => [normalizeFsPath(file), file])).values()];
	}

	private parse(file: string, modified: number | undefined, text?: string): StrictType | undefined {
		if (modified === undefined) {
			return undefined;
		}
		const cached = this.parsed.get(file);
		if (cached?.modified === modified) {
			return cached.type;
		}
		try {
			const type = parseType(file, text ?? fs.readFileSync(file, 'utf8'));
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
