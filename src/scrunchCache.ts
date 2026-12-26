import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';

/** Tells real changes from repeated reports: VS Code tells a save itself, half a second later its file watcher does so twice. */
export class ChangedFiles {
	private readonly states = new Map<string, string>();

	/** Whether file differs from the last time it was asked for here. */
	public isChanged(file: string): boolean {
		const stat = fs.statSync(file, { throwIfNoEntry: false });
		const state = `${stat?.mtimeMs}:${stat?.size}`;
		const isSame = this.states.get(file) === state;
		this.states.set(file, state);
		return !isSame;
	}

	public forget(file: string): void {
		this.states.delete(file);
	}
}

const pauseMs = 600000;

/** Files whose values took too long: tracing them again after each test would only take the same time again. */
export class SlowValues {
	private readonly paused = new Map<string, { until: number; state: string }>();

	constructor(private readonly now: () => number = Date.now) {}

	public add(file: string, compiler: number): void {
		this.paused.set(file, { until: this.now() + pauseMs, state: stateOf(file, compiler) });
	}

	/** For 10 minutes, less when file or strict (compiler is its version) changed. */
	public isPaused(file: string, compiler: number): boolean {
		const pause = this.paused.get(file);
		return pause !== undefined && this.now() < pause.until && pause.state === stateOf(file, compiler);
	}
}

function stateOf(file: string, compiler: number): string {
	const stat = fs.statSync(file, { throwIfNoEntry: false });
	return `${stat?.mtimeMs}:${stat?.size} ${compiler}`;
}

/** The .strictbinary files of each obj folder by lower case type name, listed again when the folder changed: some hold 100,000 files. */
const binariesIn = new Map<string, { modified: number; listed: number; count: number; files: Map<string, string[]> }>();
/** Listing a folder with more files takes long, it is done every 2 s at most, a type is tested once more at worst. */
const manyFiles = 5000;

/** The bytecode caches of a source file, newest first: every version of strict writes its own obj/Name.<version>.strictbinary,
 * those before 2026-12-26 wrote obj/Name.strictbinary. */
export function strictBinaries(file: string): string[] {
	const folder = path.join(path.dirname(file), 'obj');
	const modified = fs.statSync(folder, { throwIfNoEntry: false })?.mtimeMs;
	if (modified === undefined) {
		return [];
	}
	let known = binariesIn.get(folder);
	// A file written in the same tick as the listing leaves the time of the folder as it is.
	const isRecent = known !== undefined && known.count > manyFiles && Date.now() - known.listed < 2000;
	if (!known || !isRecent && (known.modified !== modified || Date.now() - modified < 100)) {
		const names = fs.readdirSync(folder);
		known = { modified, listed: Date.now(), count: names.length, files: new Map() };
		for (const name of names) {
			const type = /^(\w+)(?:\.\d+)?\.strictbinary$/i.exec(name)?.[1].toLowerCase();
			if (type) {
				known.files.set(type, [...known.files.get(type) ?? [], path.join(folder, name)]);
			}
		}
		binariesIn.set(folder, known);
	}
	const found = known.files.get(path.basename(file, '.strict').toLowerCase()) ?? [];
	const age = (binary: string) => fs.statSync(binary, { throwIfNoEntry: false })?.mtimeMs ?? 0;
	return found.length < 2 ? found : found.map((binary) => ({ binary, time: age(binary) }))
		.sort((first, second) => second.time - first.time).map(({ binary }) => binary);
}

/** The newest bytecode cache of a source file, where older versions of strict write it when there is none. */
export function strictBinaryPath(file: string): string {
	return strictBinaries(file)[0] ?? path.join(path.dirname(file), 'obj', `${path.basename(file, '.strict')}.strictbinary`);
}

export function isStrictBinaryPath(filePath: string): boolean {
	return filePath.toLowerCase().endsWith('.strictbinary');
}

/** The sources Strict lists in the first ZIP entry of the bytecode cache of file, as numbers of 7 bits per byte: the length of the
 * table, the number of names, each name as its length and characters, then stamps. Undefined for unknown formats. */
function listedSources(file: string): Buffer | undefined {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(strictBinaryPath(file), 'r');
		const header = Buffer.alloc(30);
		if (fs.readSync(descriptor, header, 0, 30, 0) !== 30 || header.readUInt32LE(0) !== 0x04034b50 ||
			header.readUInt16LE(8) !== 0 || (header.readUInt16LE(6) & 8)) { return undefined; }
		const size = header.readUInt32LE(18), nameSize = header.readUInt16LE(26), extra = header.readUInt16LE(28);
		if (size > 8 * 1024 * 1024 || nameSize !== 7) { return undefined; }
		const entry = Buffer.alloc(nameSize + extra + size);
		return fs.readSync(descriptor, entry, 0, entry.length, 30) !== entry.length || entry.subarray(0, 7).toString() !== 'sources'
			? undefined : entry.subarray(nameSize + extra);
	} catch { return undefined; } finally { if (descriptor !== undefined) { fs.closeSync(descriptor); } }
}

/** Whether the last passing run of file used one of sources (or a namesake in another folder), undefined when Strict lists nothing. */
export function usesSource(file: string, ...sources: string[]): boolean | undefined {
	const data = listedSources(file);
	const names = data && namesIn(data);
	const changed = new Set(sources.map((source) => path.basename(source)));
	return names?.some((name) => changed.has(name.slice(name.lastIndexOf('/') + 1)));
}

/** The names in what listedSources returned, undefined when it is no complete table. */
function namesIn(data: Buffer): string[] | undefined {
	const integers: number[] = [];
	let number = 0, scale = 1;
	for (const byte of data) {
		number += (byte % 128) * scale;
		if (!Number.isSafeInteger(number) || scale > 2 ** 49) { return undefined; }
		if (byte < 128) { integers.push(number); number = 0; scale = 1; } else { scale *= 128; }
	}
	const start = 1 + integers[0], count = integers[1], names: string[] = [];
	if (scale !== 1 || !count || integers.length < start + 1 + count) { return undefined; }
	let position = 2;
	for (let index = 0; index < count; index++) {
		const length = integers[position++];
		if (!Number.isInteger(length) || length < 1 || position + length > start) { return undefined; }
		names.push(String.fromCodePoint(...integers.slice(position, position + length)));
		position += length;
	}
	return position === start ? names : undefined;
}

/** Fingerprint of the sources Strict lists for file, as they are now: unchanged since a passing run, Strict would answer from its
 * cache. Its own stamps hash contents, only the names are read. stamps keeps the state of each source for the next files. */
export function cachedInputs(file: string, cwd: string, compiler: string, stamps = new Map<string, string>()): string | undefined {
	const data = listedSources(file);
	if (!data) { return undefined; }
	const stamp = (name: string) => {
		const source = path.isAbsolute(name) ? name : `${cwd}/${name}`;
		let known = stamps.get(source);
		if (known === undefined) {
			const stat = fs.statSync(source, { throwIfNoEntry: false });
			stamps.set(source, known = `${stat?.mtimeMs ?? 0}:${stat?.size ?? -1}`);
		}
		return known;
	};
	try {
		const listed = namesIn(data)?.map((name) => `${name}\0${stamp(name)}\0`).join('');
		return listed && createHash('sha256').update(data).update(listed).update(compiler).update(stamp(compiler).split(':')[0]).digest('hex');
	} catch { return undefined; }
}

/** Failed runs have no native success cache; conservatively watch project inputs until the next passing run. */
export async function failedInputs(project: string, root: string): Promise<string> {
	const visit = async (folder: string): Promise<string[]> => {
		const entries = (await fs.promises.readdir(folder, { withFileTypes: true })).sort((left, right) =>
			left.name < right.name ? -1 : 1);
		return (await Promise.all(entries.map(async (entry): Promise<string[]> => {
			const file = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				return /^[A-Z]/.test(entry.name) && !['Release', 'Debug', 'Tools', 'Backup'].includes(entry.name) ? visit(file) : [];
			}
			if (/\.(strictbinary|exe|test|o|obj|ptx|log|wasm|data|html|js)$/i.test(entry.name)) { return []; }
			const stat = await fs.promises.stat(file).catch(() => undefined);
			return [`${file}${stat?.mtimeMs ?? 0}:${stat?.size ?? -1}`];
		}))).flat();
	};
	const inputs = [await visit(project), project !== root ? await visit(root) : []].flat();
	const compiler = await fs.promises.stat(path.join(root, process.platform === 'win32' ? 'strict.exe' : 'strict'));
	return createHash('sha256').update(inputs.join('\n')).update(String(compiler.mtimeMs)).digest('hex');
}
