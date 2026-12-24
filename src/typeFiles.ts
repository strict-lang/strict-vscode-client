import * as fs from 'fs';
import * as path from 'path';
import { gitIgnored, trackedFolders } from './nativeCompiler';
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
	private ownOf: StrictType[] | undefined;
	private ownTypes: StrictType[] = [];
	private scanned = 0;
	/** What git ignores in folders, unknown before the first scan. */
	private ignored: Set<string> | undefined;
	/** A file came that git may ignore. */
	private hasNew = false;
	/** Grows with every change of the types. */
	public revision = 0;

	/** The folders with tracked types of each project beside, asked again when its git index changed. */
	private readonly tracked = new Map<string, { index: number; folders: string[] }>();

	/** beside are the projects whose types are known too, see besideProjects. */
	constructor(private readonly folders: () => string[], private readonly ignoredIn = gitIgnored,
		private readonly beside: () => string[] = () => [], private readonly trackedIn = trackedFolders) {}

	/** The types without those of the projects beside, for what lists or changes all of them. */
	public own(): StrictType[] {
		const types = this.types();
		if (this.ownOf !== types) {
			this.ownOf = types;
			this.ownTypes = types.filter((type) => type.beside === undefined);
		}
		return this.ownTypes;
	}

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
		const listed = await this.listed();
		const beside = new Map((await Promise.all(this.beside().map(async (project) =>
			(await this.filesOf(project)).map((file) => [file, project] as const)))).flat());
		const files = this.unique([...listed, ...beside.keys()]);
		const types = (await manyAtOnce(files, async (file) => {
			const modified = await fs.promises.stat(file).then((stat) => stat.mtimeMs, () => undefined);
			const cached = this.parsed.get(file);
			const isKnown = modified === undefined || cached?.modified === modified && cached.type.beside === beside.get(file);
			const text = isKnown ? undefined : await fs.promises.readFile(file, 'utf8').catch(() => undefined);
			return this.parse(file, modified, text, beside.get(file)) ?? [];
		})).flat();
		if (revision !== this.revision) {
			return this.rescan();
		}
		if (types.length !== this.all?.length || types.some((type, index) => type !== this.all![index])) {
			this.show(types);
		}
	}

	/** The .strict files Strict finds in a project beside: those in the folders of its tracked ones. */
	private async filesOf(project: string): Promise<string[]> {
		const index = await fs.promises.stat(path.join(project, '.git', 'index')).then((stat) => stat.mtimeMs, () => 0);
		let known = this.tracked.get(project);
		if (known?.index !== index) {
			known = { index, folders: await this.trackedIn(project) };
			this.tracked.set(project, known);
		}
		return (await Promise.all(known.folders.map(async (folder) => (await fs.promises.readdir(path.join(project, folder)).catch(() => []))
			.filter((name) => name.endsWith('.strict')).map((name) => path.join(project, folder, name))))).flat();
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

	private parse(file: string, modified: number | undefined, text?: string, beside?: string): StrictType | undefined {
		if (modified === undefined) {
			return undefined;
		}
		const cached = this.parsed.get(file);
		if (cached?.modified === modified && cached.type.beside === beside) {
			return cached.type;
		}
		try {
			const type = { ...parseType(file, text ?? fs.readFileSync(file, 'utf8')), ...beside ? { beside } : {} };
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
