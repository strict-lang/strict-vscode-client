import * as fs from 'fs';
import * as path from 'path';

export const compilerFile = process.platform === 'win32' ? 'strict.exe' : 'strict';
export const strictNotFound = `${compilerFile} not found: build it in ../Strict next to strict-vscode-client (preferred) or ` +
	`add the folder with ${compilerFile} and the base .strict types to your PATH`;

export function normalizeFsPath(filePath: string): string {
	return filePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Folder strict runs in for a file or folder: its repository, else the innermost workspace folder holding it, else its own
 * folder. Strict looks up types in it and all its sub folders, prints paths relative to it and copies linked packages into it. */
export function projectFolder(target: string, workspaceFolders: string[]): string {
	for (let folder = target, child = ''; folder !== child; child = folder, folder = path.dirname(folder)) {
		if (fs.existsSync(path.join(folder, '.git'))) {
			return folder;
		}
	}
	return workspaceFolders.filter((folder) => !path.relative(folder, target).startsWith('..') &&
		!path.isAbsolute(path.relative(folder, target))).sort((first, second) => second.length - first.length)[0] ??
		path.dirname(target);
}

/** target relative to folder with / like Strict expects (with \ it finds no native code), `.` for folder itself. */
export function strictPath(folder: string, target: string): string {
	return path.relative(folder, target).split(path.sep).join('/') || '.';
}

/** `package/folder/filename` relative to Strict root, git repository or workspace folder, else last path segments. */
export function displayPath(file: string, root?: string, workspaceFolders: string[] = []): string {
	const normalizedFile = normalizeFsPath(file);
	const normalizedRoot = root ? normalizeFsPath(root) : '';
	if (normalizedRoot && normalizedFile.startsWith(`${normalizedRoot}/`)) {
		return `${path.basename(root!)}/${strictPath(root!, file)}`;
	}
	const project = projectFolder(file, workspaceFolders);
	const isKnownRoot = normalizeFsPath(project) !== normalizeFsPath(path.dirname(file)) ||
		fs.existsSync(path.join(project, '.git')) ||
		workspaceFolders.some((folder) => normalizeFsPath(folder) === normalizeFsPath(project));
	if (isKnownRoot) {
		return `${path.basename(project)}/${strictPath(project, file)}`;
	}
	const parts = file.replace(/\\/g, '/').split('/').filter((part) => part && !/^[A-Za-z]:$/.test(part));
	return parts.length > 3 ? parts.slice(-3).join('/') : parts.join('/');
}

/** Base types folder Strict picks in cwd (Execute.Root), passed before arguments, else it takes a first one naming a folder. */
export function rootArgument(cwd: string, root: string): string {
	return fs.existsSync(path.join(cwd, 'Any.strict')) ? '.' : root.split(path.sep).join('/');
}

/** printed, a path Strict printed, resolved against the first of folders that has it, else against the first folder. */
export function resolveIn(printed: string, folders: string[]): string {
	const candidates = folders.map((folder) => path.resolve(folder, printed));
	return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

/** The places in line of a terminal like `./Apps/Sum.strict:line 4` with their zero based line, in the first of folders that has the
 * file, else in one of files with that name: a stack only has names. */
export function terminalLinks(line: string, folders: string[], files: string[]):
	Array<{ startIndex: number; length: number; file: string; line: number }> {
	return [...line.matchAll(/([^\s"'()]+\.strict):(?:line )?(\d+)/g)].flatMap((match) => {
		const candidate = resolveIn(match[1], folders);
		const file = candidate && fs.existsSync(candidate) ? candidate : files.find((other) => path.basename(other) === match[1]);
		return file ? [{ startIndex: match.index, length: match[0].length, file, line: Math.max(0, Number(match[2]) - 1) }] : [];
	});
}

/** Whether file or one of its folders is in ignored, normalized paths like gitIgnored returns them. */
export function isIgnoredBy(file: string, ignored: Set<string>): boolean {
	for (let entry = file; path.dirname(entry) !== entry; entry = path.dirname(entry)) {
		if (ignored.has(normalizeFsPath(entry))) {
			return true;
		}
	}
	return false;
}

/** The git repositories Strict looks for types in after folders (projects) and root: the ones next to each project, without a
 * Strict there those next to root when it is on the same drive. Other copies of Strict are left out. */
export function besideProjects(folders: string[], root: string): string[] {
	const known = [...folders, root].map(normalizeFsPath);
	const isNew = (project: string) => !known.some((folder) => `${normalizeFsPath(project)}/`.startsWith(`${folder}/`));
	const found = folders.flatMap((folder) => {
		const near = repositoriesIn(path.dirname(folder));
		const isApart = path.parse(folder).root.toLowerCase() !== path.parse(root).root.toLowerCase();
		return near.some(isStrictCopy) || isApart ? near : [...near, ...repositoriesIn(path.dirname(root))];
	});
	return [...new Map(found.filter((project) => isNew(project) && !isStrictCopy(project)).map((project) =>
		[normalizeFsPath(project), project])).values()];
}

function isStrictCopy(folder: string): boolean {
	return fs.existsSync(path.join(folder, 'Any.strict'));
}

function repositoriesIn(folder: string): string[] {
	try {
		return fs.readdirSync(folder).filter((name) => /^[A-Z]/.test(name)).map((name) => path.join(folder, name))
			.filter((project) => fs.statSync(path.join(project, '.git'), { throwIfNoEntry: false })?.isDirectory());
	} catch {
		return [];
	}
}

/** Ignored folders named in one search, a command line has its limit. */
const mostExcluded = 100;

/** Glob of the folders of names and the ones git ignores (like gitIgnored returns them) in folder, outer ones first, so a search
 * does not walk through a hundred thousand folders of data. Their capitals are unknown, searches tell those apart. */
export function excludedFolders(names: string[], folder: string, ignored: Set<string>): string {
	const start = `${normalizeFsPath(folder)}/`;
	const inside = [...ignored].filter((entry) => entry.startsWith(start) && !names.includes(path.basename(entry)))
		.map((entry) => entry.slice(start.length)).filter((entry) => !/[^\w/. -]/.test(entry));
	const depth = (entry: string) => entry.split('/').length;
	const outer = inside.sort((first, second) => depth(first) - depth(second)).slice(0, mostExcluded);
	const anyCase = (entry: string) => entry.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
	return `{${[...names.map((name) => `**/${name}/**`), ...outer.map((entry) => `${anyCase(entry)}/**`)].join(',')}}`;
}

export const strictDocumentSelector = [
	{ language: 'strict', scheme: 'file' },
	{ language: 'strict', scheme: 'untitled' }
];

export function newestExistingFile(paths: string[]): string | undefined {
	let best: { filePath: string; mtime: number } | undefined;
	for (const filePath of paths) {
		try {
			const stat = fs.statSync(filePath);
			if (!stat.isFile()) {
				continue;
			}
			if (!best || stat.mtimeMs > best.mtime) {
				best = { filePath, mtime: stat.mtimeMs };
			}
		} catch {
		}
	}
	return best?.filePath;
}

export function defaultSearchRoots(workspaceFolders: string[] = [], extensionPath?: string): string[] {
	const roots: string[] = [];
	for (const folder of workspaceFolders) {
		roots.push(folder);
		roots.push(path.dirname(folder));
		roots.push(path.join(path.dirname(folder), 'Strict'));
		roots.push(path.join(folder, 'Strict'));
	}
	if (extensionPath) {
		roots.push(path.dirname(extensionPath));
		roots.push(path.join(path.dirname(extensionPath), 'Strict'));
	}
	return [...new Set(roots.map((root) => path.normalize(root)))];
}

/** Strict folder with the newest strict compiler (next to the base types), checked on every call so rebuilds are used at once.
 * Without any Strict repository the first strict on PATH is used, then the copy bundled in the .vsix (strict/). */
export function findStrictRoot(configured: string | undefined, workspaceFolders: string[], extensionPath?: string,
	searchPath = process.env.PATH ?? ''): string | undefined {
	if (configured?.trim()) {
		return newestRoot([configured.trim()]);
	}
	return newestRoot(defaultSearchRoots(workspaceFolders, extensionPath)) ??
		searchPath.split(path.delimiter).find((folder) => folder && newestRoot([folder])) ??
		(extensionPath ? newestRoot([path.join(extensionPath, 'strict')]) : undefined);
}

function newestRoot(roots: string[]): string | undefined {
	const newest = newestExistingFile(roots.map((root) => path.join(root, compilerFile)));
	return newest ? path.dirname(newest) : undefined;
}

/** Every folder with strict that findStrictRoot looks at: the configured one, the repositories, PATH, the bundled copy. */
export function strictRoots(configured: string | undefined, workspaceFolders: string[], extensionPath?: string,
	searchPath = process.env.PATH ?? ''): string[] {
	const seen = new Set<string>();
	return [...(configured?.trim() ? [configured.trim()] : []), ...defaultSearchRoots(workspaceFolders, extensionPath),
		...searchPath.split(path.delimiter).filter(Boolean), ...(extensionPath ? [path.join(extensionPath, 'strict')] : [])]
		.filter((root) => fs.existsSync(path.join(root, compilerFile)) && !seen.has(normalizeFsPath(root)) &&
			seen.add(normalizeFsPath(root)));
}
