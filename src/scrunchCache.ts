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

/** The bytecode cache Strict writes for a source file: obj/Name.strictbinary next to it. */
export function strictBinaryPath(file: string): string {
	return path.join(path.dirname(file), 'obj', path.basename(file).replace(/\.strict$/, '.strictbinary'));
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

/** Whether the last passing run of file used source (or a namesake in another folder), undefined when Strict lists nothing. */
export function usesSource(file: string, source: string): boolean | undefined {
	const data = listedSources(file);
	const name = [...path.basename(source)].map((character) => character.codePointAt(0)!);
	return data && (data.includes(sevenBits([name.length, ...name])) || data.includes(sevenBits(['/'.charCodeAt(0), ...name])));
}

function sevenBits(numbers: number[]): Buffer {
	return Buffer.from(numbers.flatMap((number) => {
		const bytes: number[] = [];
		for (let rest = number; rest > 0; rest = Math.floor(rest / 128)) {
			bytes.push(rest % 128 + (rest >= 128 ? 128 : 0));
		}
		return bytes;
	}));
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
		const integers: number[] = [];
		let number = 0, scale = 1;
		for (const byte of data) {
			number += (byte % 128) * scale;
			if (!Number.isSafeInteger(number) || scale > 2 ** 49) { return undefined; }
			if (byte < 128) { integers.push(number); number = 0; scale = 1; } else { scale *= 128; }
		}
		if (scale !== 1) { return undefined; }
		const start = 1 + integers[0], count = integers[1], hash = createHash('sha256').update(data);
		if (!count || integers.length < start + 1 + count) { return undefined; }
		let position = 2, listed = '';
		for (let index = 0; index < count; index++) {
			const length = integers[position++];
			if (!Number.isInteger(length) || length < 1 || position + length > start) { return undefined; }
			const name = String.fromCodePoint(...integers.slice(position, position + length));
			position += length;
			listed += `${name}\0${stamp(name)}\0`;
		}
		return position !== start ? undefined : hash.update(listed).update(compiler).update(stamp(compiler).split(':')[0]).digest('hex');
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
