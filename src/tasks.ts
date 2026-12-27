import * as fs from 'fs';
import * as path from 'path';
import { projectFolder, rootArgument, strictPath } from './paths';
import { discoverStrictTests, DiscoveredMethod } from './scrunchDiscover';
import { gitIgnored } from './nativeCompiler';
import { strictFilesAsync } from './strictIndex';

/** `strict` task: runs the Run method of file natively, or command (run on the VM, test, check, build, update) on a file or folder. */
export type StrictTask = { type: string; file: string; command?: string; args?: string[] };

/** `Run`, `Run(page Number = 0)` or `Run(arguments Texts)` returning nothing or an exit code. */
const programHeader = /^Run(?:\(.*\))?(?: Number)?(?: slow| native)*$/;

/** The Run methods that are programs (`Run(numbers)` ones take arguments). One with tests is a normal method unless it can start
 * from the command line, games test their Run with wrong arguments. */
export function runMethods(source: string): DiscoveredMethod[] {
	return discoverStrictTests(source).filter((method) => method.name === 'Run' && (method.tests.length === 0 ||
		programHeader.test(method.header) && (method.runnable || method.header.startsWith('Run(arguments Texts)'))));
}

/** Name and `strict` arguments of a task with its file relative to folder, run in the project folder (cwd) of that file, an
 * update in the folder it refreshes (Strict copies packages into the cwd), arguments after the base types in root. A run on the
 * VM takes only the arguments and starts in the folder of its program, where a game finds its Content. Without Content and git
 * it starts in the project folder, elsewhere Strict does not find the types of the other folders. A build of the project folder
 * itself names no file, Strict chooses the program: in its own folder that is `strict build`, which replaces strict. */
export function taskCommand(task: StrictTask, folder: string, workspaceFolders: string[], root: string):
	{ name: string; args: string[]; cwd: string } {
	const file = path.resolve(folder, task.file);
	const isRun = task.command === 'run';
	const project = projectFolder(file, workspaceFolders);
	const cwd = task.command === 'update' ? file : isRun && (fs.existsSync(path.join(path.dirname(file), 'Content')) ||
		fs.existsSync(path.join(project, '.git'))) ? path.dirname(file) : project;
	return {
		name: task.command ? `${task.command} ${path.basename(file)}` : `Run ${path.basename(file, '.strict')}`,
		args: [...(task.command ? [task.command] : []), ...(task.command === 'build' && file === cwd ? [] : [strictPath(cwd, file)]),
			...task.args?.length ? [...(isRun ? [] : [rootArgument(cwd, root)]), ...task.args] : []], cwd
	};
}

/** Whether strict leaves the tests of this build to the background, the ones for a platform test first. */
export function testsLater(task: StrictTask): boolean {
	return task.command === 'build' && (task.args ?? []).every((arg) => arg === 'fast');
}

/** Test and check the folder, build the current file and run every program that needs no arguments. */
export async function detectedTasks(folder: string, current?: string): Promise<StrictTask[]> {
	const relative = current?.endsWith('.strict') ? path.relative(folder, current) : '..';
	const programs = await Promise.all((await strictFilesAsync(folder, await gitIgnored(folder))).map(async (file) =>
		runMethods(await fs.promises.readFile(file, 'utf8').catch(() => '')).some((method) => method.runnable && method.tests.length === 0) ? [file] : []));
	return [{ type: 'strict', command: 'test', file: '.' }, { type: 'strict', command: 'check', file: '.' },
		...(relative.startsWith('..') || path.isAbsolute(relative) ? [] : [{ type: 'strict', command: 'build', file: relative }]),
		...programs.flat().map((file) => ({ type: 'strict', file: path.relative(folder, file) }))];
}

/** The programs to run for target: a file with Run itself, for a helper file the program named like its folder, else all in it,
 * else those of the folders above up to project. For a folder the same, then those in the folders below. */
export function runTargets(target: string, project?: string): string[] {
	if (!fs.existsSync(target)) { return []; }
	if (!fs.statSync(target).isDirectory()) {
		if (!target.endsWith('.strict')) { return []; }
		if (isProgram(target)) { return [target]; }
		for (let folder = path.dirname(target); ; folder = path.dirname(folder)) {
			const programs = programsIn(folder);
			if (programs.length > 0) { return programs; }
			const above = project === undefined ? '' : path.relative(project, folder);
			if (!above || above.startsWith('..') || path.isAbsolute(above)) { return [target]; }
		}
	}
	const files = programsIn(target);
	if (files.length) { return files; }
	return fs.readdirSync(target, { withFileTypes: true }).filter((entry) => entry.isDirectory() &&
		/^[A-Z]/.test(entry.name) && !['Release', 'Debug', 'Tools'].includes(entry.name))
		.flatMap((entry) => runTargets(path.join(target, entry.name)));
}

function isProgram(file: string): boolean {
	return runMethods(fs.readFileSync(file, 'utf8')).length > 0;
}

function programsIn(folder: string): string[] {
	const named = path.join(folder, path.basename(folder) + '.strict');
	return fs.existsSync(named) && isProgram(named) ? [named] : fs.readdirSync(folder).filter((name) => name.endsWith('.strict')).
		map((name) => path.join(folder, name)).filter(isProgram);
}

/** Native games run where `strict build` delivers them (BuildOutput.Deliver: beside the source), in that folder for Content. */
export function nativeGame(file: string): { file: string; cwd: string } | undefined {
	const cwd = path.dirname(file);
	if (process.platform !== 'win32' || !fs.existsSync(path.join(cwd, 'Content'))) { return; }
	return { file: path.join(cwd, path.basename(file, '.strict') + '.exe'), cwd };
}

/** Platforms of the Release button, the own one first: `strict build <file> <option>` puts the files into Release/<label>. */
export function releasePlatforms(platform = process.platform): Array<{ label: string; option: string }> {
	const isMac = platform === 'darwin';
	return [...(platform === 'win32' ? [{ label: 'Windows', option: 'windows' }] : []),
		isMac ? { label: 'MacOS', option: 'macos' } : { label: 'Linux', option: 'linux' }, { label: 'Web', option: 'web' },
		{ label: 'Android', option: 'android' }, ...(isMac ? [{ label: 'iOS', option: 'ios' }] : [])];
}

/** Platform and mode choices for `Strict: Build for Platform...`, matching `strict build` options. */
export function buildPlatforms(platform = process.platform): Array<{ label: string; description: string; args: string[] }> {
	return [
		{ label: 'Web', description: 'Build .html, .js and .wasm for the browser', args: ['web'] },
		{ label: 'Web (Fast Edit)', description: 'Faster unoptimized web build to try an edit', args: ['web', 'edit'] },
		{ label: 'Android', description: 'Build arm64-v8a shared library and stage Release/Android', args: ['android'] },
		...(platform === 'darwin' ? [{ label: 'iOS', description: 'Build arm64 iOS static archive and stage Release/iOS', args: ['ios'] }] : []),
		{ label: 'Fast (CPU only)', description: 'Quick local build, GPU loops run on the CPU', args: ['fast'] },
		{ label: 'Library (Shared + C#)', description: 'Build a shared library and C# binding', args: ['library'] },
		...(platform === 'win32'
			? [{ label: 'Windows', description: 'Release build for Windows', args: ['windows'] },
				{ label: 'Windows + Linux', description: 'Build for Windows and Linux through WSL', args: [] }]
			: [{ label: platform === 'darwin' ? 'macOS' : 'Linux', description: 'Native build for this platform', args: [] }])
	];
}
