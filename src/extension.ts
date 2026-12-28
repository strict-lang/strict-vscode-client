import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerCodeActionProvider } from './codeActions';
import { registerRunLenses } from './codeLens';
import { afterTyping, DecorationController, readSettings, registerDecorationLifecycle, showResultCommand } from './decorations';
import { diagnosticCode, DiagnosticHighlighter, polishDiagnostic } from './diagnostics';
import { issueTarget } from './fixes';
import { CompilerWatch } from './compilerWatch';
import { StrictLanguage } from './language';
import { refreshStatusCommand, registerLanguageStatus } from './languageStatus';
import {
	affectedFiles, checkIssues, crashLocation, crashText, dependents, errorRule, focusedQueue, hasLastTests, isOnDemand, lastFailures, lineCounts, lineValues, LineValue,
	memoryNow, movedLine, nextProblem, Problem, runCheck, runLastTests, runStrict, runValues, StrictRun, startProcess, stopProcess, stopProcesses, stopTree, testProcesses, testResults,
	withoutLastTests, withoutLocation
} from './nativeCompiler';
import {
	compilerFile, findStrictRoot, normalizeFsPath, projectFolder, resolveIn, rootArgument, strictNotFound, strictPath, strictRoots, terminalLinks
} from './paths';
import { cachedInputs, failedInputs, isStrictBinaryPath, SlowValues, strictBinaryPath, usesSource } from './scrunchCache';
import { discoverStrictTests, isNativeHeader, isSlowHeader } from './scrunchDiscover';
import { pullWithoutBuild } from './pulledStrict';
import { registerScrunch, ScrunchController, ScrunchTester, testErrorSource } from './scrunch';
import { atMostEvery, inSlices, manyAtOnce } from './slices';
import { PlayedProgram, runsBesideServer } from './playedProgram';
import { rememberClient, stopOwnServers } from './strictServers';
import {
	buildPlatforms, detectedTasks, nativeGame, releasePlatforms, runMethods, runTargets, StrictTask, taskCommand, testsLater
} from './tasks';

const notFound = `${strictNotFound} (restart VS Code after changing PATH), or set strict.root`;
let output: vscode.OutputChannel;
let extensionPath: string;
const builds = new Map<vscode.TaskExecution, () => void>();
const taskEnds = new Map<vscode.TaskExecution, () => void>();
/** Process ids of tasks. */
const processIds = new WeakMap<vscode.TaskExecution, number>();
/** Running programs that may use a strict server. */
const programs = new Map<vscode.TaskExecution, PlayedProgram>();
/** The build or program Play started, until it ends or Stop ends it. */
let playing: { execution: vscode.TaskExecution; start: Promise<void>; started: () => void; end: Promise<void>; ended: () => void } | undefined;
/** Grows with every Play and Stop, an older Play still waiting for its turn starts nothing. */
let plays = 0;
let playTurn: Promise<unknown> = Promise.resolve();
/** The file of the last program Play started, for the links in its terminal. */
let played: string | undefined;
/** Programs and builds that ended, a short one does before VS Code returned its execution. */
const ended = new WeakSet<vscode.TaskExecution>();
/** Tells about red tests of edited files beside the program in a project folder. */
let showRedTests: undefined | ((project: string, saved: string[]) => Promise<void>);
/** Release builds and the folder strict puts their files into, opened once they succeeded. */
const releases = new Map<vscode.TaskExecution, string>();
let showButtons = () => { };
/** VS Code reports the process of a task this long after its start at most. */
const taskStartMs = 5000;
/** A program that does not end this long after Stop does not keep the next one from starting. */
const stopMs = 5000;
/** Pauses SCrunch until the returned function is called. */
let holdTests: undefined | (() => () => void);
/** Shows the red tests of the last build in a project folder once strict ran them. */
let showLastTests: undefined | ((project: string) => Promise<void>);
/** The pull told for each Strict folder, kept for all windows. */
let toldPulls: vscode.Memento;
/** The running build of a pulled Strict, programs started meanwhile wait for it. */
let strictBuild: Promise<boolean> | undefined;
/** Programs started right after their build, its tests are shown already. */
const justBuilt = new Set<string>();

/** Returns the failed tests shown in the editor and Testing view, whether tests wait for a build, the program Stop would end and when the language features
 * work, for the tests running in VS Code. */
export function activate(context: vscode.ExtensionContext):
	{ failedTests: () => Problem[]; isHeld: () => boolean; playing: () => string | undefined; ready: Promise<void> } {
	output = vscode.window.createOutputChannel('Strict');
	extensionPath = context.extensionPath;
	const decorations = new DecorationController(context.extensionPath);
	registerDecorationLifecycle(context, decorations);
	const language = new StrictLanguage(strictRoot, projectOf);
	toldPulls = context.globalState;
	const tester = new NativeTester(() => scrunch, context.workspaceState, () => language.reload());
	const scrunch = registerScrunch(decorations, tester, context.workspaceState);
	holdTests = () => tester.hold();
	showLastTests = (project) => tester.showLastTests(project);
	showRedTests = (project, saved) => tester.showRedTests(project, saved);
	if (!strictRoot()) {
		output.appendLine(notFound);
		void vscode.window.showWarningMessage(notFound);
	}
	context.subscriptions.push(output, tester, scrunch, new DiagnosticHighlighter(), registerCodeActionProvider(),
		language,
		vscode.window.registerFileDecorationProvider({
			provideFileDecoration: (uri) => isStrictBinaryPath(uri.fsPath)
				? { color: new vscode.ThemeColor('gitDecoration.ignoredResourceForeground'), tooltip: 'Cached compiled bytecode' }
				: undefined
		}),
		vscode.tasks.registerTaskProvider('strict', {
			provideTasks: async () => strictRoot() ? (await Promise.all((vscode.workspace.workspaceFolders ?? []).map(async (folder) =>
				Promise.all((await detectedTasks(folder.uri.fsPath, vscode.window.activeTextEditor?.document.fileName)).map((definition) =>
					runTask(definition, folder)))))).flat().filter((task) => task !== undefined) : [],
			resolveTask: (task) => runTask(task.definition, task.scope)
		}),
		vscode.commands.registerCommand('strict-vscode-client.runFile', (uri?: vscode.Uri) => runFile(uri, [], 'run')),
		vscode.commands.registerCommand('strict-vscode-client.runNative', (uri?: vscode.Uri) => runFile(uri, [])),
		vscode.commands.registerCommand('strict-vscode-client.run', async (uri?: vscode.Uri) => {
			const text = await vscode.window.showInputBox({ prompt: 'Arguments passed to Run', placeHolder: 'e.g. 5 10' });
			if (text !== undefined) {
				await runFile(uri, text.split(/\s+/).filter(Boolean), 'run');
			}
		}),
		vscode.commands.registerCommand('strict-vscode-client.scrunch.focus', () => scrunch.showInTesting()),
		vscode.commands.registerCommand('strict-vscode-client.scrunch.showLineTests', () => scrunch.showLineTests()),
		vscode.commands.registerCommand('strict-vscode-client.scrunch.slowestTests', () => scrunch.showSlowestTests()),
		vscode.commands.registerCommand('strict-vscode-client.scrunch.timeAll', () => tester.timeAll()),
		vscode.commands.registerCommand(showResultCommand, (uri: string, lineNumber: number) =>
			scrunch.showResult(uri, lineNumber)),
		vscode.window.onDidChangeVisibleTextEditors(() => tester.showValues()),
		vscode.window.onDidChangeActiveTextEditor(() => tester.resume()),
		vscode.window.onDidChangeWindowState((state) => state.focused && tester.resume()),
		vscode.tasks.onDidStartTask((event) => {
			if (event.execution.task.definition.command === 'build') { builds.set(event.execution, holdTests!()); }
		}),
		vscode.tasks.onDidStartTaskProcess(({ execution, processId }) => {
			const root = strictRoot();
			processIds.set(execution, processId);
			const { definition, execution: process, scope } = execution.task;
			if (root && definition.command === 'run' && process instanceof vscode.ProcessExecution && !process.options?.env?.STRICT_SERVER) {
				programs.set(execution, new PlayedProgram(processId, root, strictCommand(definition as StrictTask, root, scope).source));
			}
			if (playing?.execution === execution) { playing.started(); }
			if (root && definition.type === 'strict') {
				taskEnds.set(execution, rememberClient(processId, path.join(root, compilerFile), Date.now() - taskStartMs));
			}
		}),
		vscode.tasks.onDidEndTaskProcess((event) => {
			const released = event.exitCode === 0 ? releases.get(event.execution) : undefined;
			if (released) {
				void vscode.env.openExternal(vscode.Uri.file(fs.existsSync(released) ? released : path.dirname(released)));
			}
			releases.delete(event.execution);
			taskEnds.get(event.execution)?.();
			taskEnds.delete(event.execution);
			void programs.get(event.execution)?.ended();
			programs.delete(event.execution);
			afterTask(event.execution.task, event.exitCode);
		}),
		vscode.tasks.onDidEndTask((event) => {
			ended.add(event.execution);
			if (event.execution === playing?.execution) {
				playing.ended();
				playing = undefined;
				showButtons();
			}
			builds.get(event.execution)?.();
			builds.delete(event.execution);
		}),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration('strict.root')) {
				compiler = new CompilerWatch();
				lookedAt = -Infinity;
				void scrunch.discoverWorkspace();
			} else if (event.affectsConfiguration('strict.slowTestMilliseconds')) {
				readSettings();
				scrunch.republish();
			}
		}),
		vscode.commands.registerCommand('strict-vscode-client.buildPlatform', async (uri?: vscode.Uri) => {
			const selected = await vscode.window.showQuickPick(buildPlatforms(), { title: 'Build for platform' });
			if (selected) { await runFile(uri, selected.args, 'build'); }
		}),
		vscode.commands.registerCommand('strict-vscode-client.stop', () => {
			plays++;
			return stopPlaying();
		}),
		vscode.window.registerTerminalLinkProvider(strictLinks(() => language.allTypes().map((type) => type.file))),
		vscode.commands.registerCommand('strict-vscode-client.release', async (uri?: vscode.Uri) => {
			const selected = await vscode.window.showQuickPick(releasePlatforms(), { title: 'Release for platform' });
			const build = selected && await runFile(uri, [selected.option], 'build');
			if (build) {
				releases.set(build, path.join(path.dirname(build.task.definition.file as string), 'Release', selected.label));
			}
		}),
		...playButtons(),
		vscode.commands.registerCommand('strict-vscode-client.buildNative', (uri?: vscode.Uri) => runFile(uri, [], 'build')),
		vscode.commands.registerCommand('strict-vscode-client.updatePackages', (uri?: vscode.Uri) => updatePackages(uri)),
		vscode.commands.registerCommand('strict-vscode-client.getStarted', () =>
			vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#start`, false)),
		registerRunLenses(),
		registerLanguageStatus(strictRoot, () => strictRoots(...rootSearch()), (line) => output.appendLine(line))
	);
	return { failedTests: () => scrunch.failedTests(), isHeld: () => tester.isHeld(),
		playing: () => playing?.execution.task.name, ready: language.ready };
}

/** VS Code closes, reloads its window or turns this extension off and waits up to 5 s for it. */
export async function deactivate(): Promise<void> {
	holdTests?.();
	stopProcesses();
	await Promise.all([...programs.values()].map((program) => program.stop()));
	await stopOwnServers();
}

function strictRoot(): string | undefined {
	if (performance.now() - lookedAt > statusMs) {
		lookAtCompiler();
	}
	return compiler.root;
}

/** The status bar changes and strictRoot looks for a newer strict at most this often, hundreds of tests end one after another. */
const statusMs = 250;
let compiler = new CompilerWatch();
let lookedAt = -Infinity;

function lookAtCompiler(): void {
	lookedAt = performance.now();
	compiler.look(findStrictRoot(...rootSearch()));
}

/** Where findStrictRoot and strictRoots look: strict.root, the workspace folders and this extension. */
function rootSearch(): [string | undefined, string[], string] {
	return [vscode.workspace.getConfiguration('strict').get<string>('root'),
		vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [], extensionPath];
}

/** Folder strict runs in for a file or folder, see projectFolder. */
function projectOf(target: string): string {
	return projectFolder(target, rootSearch()[1]);
}

/** Play, Stop (only while a program runs) and Release in the status bar while a Strict file is in front. */
function playButtons(): vscode.Disposable[] {
	const button = (name: string, command: string, priority: number) => {
		const item = vscode.window.createStatusBarItem(`strict.${command}`, vscode.StatusBarAlignment.Left, priority);
		item.name = `Strict ${name}`;
		item.command = `strict-vscode-client.${command}`;
		return item;
	};
	const play = button('Play', 'runFile', 3);
	const stop = button('Stop', 'stop', 2);
	const release = button('Release', 'release', 1);
	stop.text = '$(debug-stop) Stop';
	release.text = '$(package) Release';
	showButtons = () => {
		stop.tooltip = playing ? `Stop ${path.basename(playing.execution.task.definition.file as string, '.strict')}` : undefined;
		playing ? stop.show() : stop.hide();
		const document = vscode.window.activeTextEditor?.document;
		if (document?.languageId !== 'strict' || document.uri.scheme !== 'file') {
			return [play, release].forEach((item) => item.hide());
		}
		const programs = runTargets(document.fileName, projectOf(document.fileName));
		const name = programs.length === 1 ? path.basename(programs[0], '.strict') : '';
		play.text = `$(play) ${name || 'Play'}`;
		play.tooltip = `Run ${name || 'the program'} at once on the Strict VM (F5)`;
		release.tooltip = `Build the release of ${name || 'the program'} for a platform, then open the folder with its files`;
		play.show();
		release.show();
	};
	showButtons();
	return [play, stop, release, vscode.window.onDidChangeActiveTextEditor(showButtons), vscode.workspace.onDidSaveTextDocument(showButtons)];
}

/** Ends the program of Play with everything it started and waits until it is gone. */
async function stopPlaying(): Promise<void> {
	const stopped = playing;
	if (!stopped) {
		return;
	}
	const wait = (what: Promise<void>) => Promise.race([what, new Promise((resolve) => setTimeout(resolve, stopMs))]);
	if (!(stopped.execution.task.execution instanceof vscode.CustomExecution)) {
		await wait(stopped.start);
		const id = processIds.get(stopped.execution);
		if (id !== undefined && playing === stopped) {
			await (programs.get(stopped.execution)?.stop() ?? stopTree(id));
			await wait(stopped.end);
		}
	}
	if (playing === stopped) {
		stopped.execution.terminate();
		await wait(stopped.end);
	}
}

function programOf(execution: vscode.TaskExecution): NonNullable<typeof playing> {
	let started = () => {};
	let finished = () => {};
	const start = new Promise<void>((resolve) => started = resolve);
	const end = new Promise<void>((resolve) => finished = resolve);
	if (processIds.has(execution)) {
		started();
	}
	return { execution, start, started, end, ended: () => { started(); finished(); } };
}

/** Starts task as the program of Play once the one before is gone, undefined when a newer Play or Stop came first. */
function play(task: StrictTask, turn: number, folder?: vscode.WorkspaceFolder): Promise<vscode.TaskExecution | undefined> {
	const next = playTurn.then(async () => {
		if (turn !== plays) { return undefined; }
		await stopPlaying();
		const execution = turn === plays ? await execute(task, folder) : undefined;
		if (execution && !ended.has(execution)) {
			playing = programOf(execution);
			showButtons();
		}
		if (execution && turn !== plays) {
			await stopPlaying();
		}
		return execution;
	});
	playTurn = next.catch(() => undefined);
	return next;
}

/** Links to the lines Strict prints in a terminal, `./Apps/Sum.strict:line 4` from the project folder and `Sum.strict:line 4` of
 * a stack from any folder: VS Code itself only looks in the folder the program started in. */
function strictLinks(files: () => string[]): vscode.TerminalLinkProvider<vscode.TerminalLink & { file: string; line: number }> {
	return {
		provideTerminalLinks: ({ line }) => terminalLinks(line, printedFolders(), files()).map((link) => ({ ...link,
			tooltip: `Open ${path.basename(link.file)} in line ${link.line + 1}` })),
		handleTerminalLink: async ({ file, line }) => {
			await vscode.window.showTextDocument(vscode.Uri.file(file), { selection: new vscode.Range(line, 0, line, 0) });
		}
	};
}

/** Where a file printed in a terminal may be: beside the played program, in its project, the workspace or the base types. */
function printedFolders(): string[] {
	const root = strictRoot();
	return [...played ? [path.dirname(played), projectOf(played)] : [], ...rootSearch()[1], ...root ? [root] : []];
}

/** Runs the Run method of uri (or the current file) with args natively, built first where Strict leaves the tests to the
 * background, or command on it: run starts it on the VM in place of the program Play started before. */
async function runFile(uri: vscode.Uri | undefined, args: string[], command?: string): Promise<vscode.TaskExecution | undefined> {
	const editor = vscode.window.activeTextEditor?.document;
	const target = uri?.fsPath ?? (editor?.languageId === 'strict' ? editor.uri.fsPath :
		vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	const files = target ? runTargets(target, projectOf(target)) : [];
	const selected = files.length > 1 ? await vscode.window.showQuickPick(files.map((file) =>
		({ label: path.basename(file), description: vscode.workspace.asRelativePath(file), file })), { title: 'Choose Strict program' }) : undefined;
	if (files.length > 1 && !selected) { return; }
	const file = selected?.file ?? files[0];
	const isProgram = !command || command === 'run';
	let turn = isProgram ? ++plays : 0;
	const document = file ? await vscode.workspace.openTextDocument(vscode.Uri.file(file)) : undefined;
	if (!document || document.languageId !== 'strict') {
		void vscode.window.showErrorMessage('Open a .strict file to run.');
		return;
	}
	const project = projectOf(document.fileName);
	const unsaved = vscode.workspace.textDocuments.filter((other) => other.isDirty && other.languageId === 'strict' &&
		other.uri.scheme === 'file' && projectOf(other.fileName) === project);
	if ((await Promise.all(unsaved.map((other) => other.save()))).includes(false)) {
		void vscode.window.showErrorMessage('Not started, a changed file could not be saved.');
		return;
	}
	const task = { type: 'strict', file: document.uri.fsPath, args, ...(command ? { command } : {}) };
	const folder = vscode.workspace.getWorkspaceFolder(document.uri);
	if (!await buildPulledStrict(async () => {
		if (isProgram) {
			turn = ++plays;
			await stopPlaying();
		}
	})) { return; }
	if (!isProgram) {
		return execute(task, folder);
	}
	if (turn !== plays) { return; } // A newer Play or Stop came while the files were opened and saved, its program is not this one's.
	played = task.file;
	if (command) {
		void stopPlaying();
		const started = await play(task, turn, folder);
		if (started) {
			void showRedTests?.(project, unsaved.map((other) => other.fileName));
		}
		return started;
	}
	const root = strictRoot();
	void stopPlaying();
	if (root && vscode.workspace.workspaceFolders?.length && !nativeGame(task.file) &&
		runMethods(document.getText()).length > 0 && await hasLastTests(root)) {
		if (await exitCode(() => play({ type: 'strict', command: 'build', file: task.file }, turn, folder)) !== 0 || turn !== plays) {
			return;
		}
		justBuilt.add(task.file);
	}
	return play(task, turn, folder);
}

/** Offers once for each pull to build the strict in use when it is older than the pulled sources of its folder, onBuild runs
 * before that build. False when it failed, else the program can start, with the strict that is there when nobody wants it. */
async function buildPulledStrict(onBuild: () => Promise<void>): Promise<boolean> {
	const root = strictRoot();
	if (strictBuild || !root) {
		return strictBuild ?? true;
	}
	const told = `strict.pull:${normalizeFsPath(root)}`;
	const pull = await pullWithoutBuild(root);
	if (!pull || strictBuild || toldPulls.get(told) === pull) {
		return strictBuild ?? true;
	}
	void toldPulls.update(told, pull);
	const build = 'Build Strict and start';
	// An error message with buttons stays until it is answered, the others hide after some seconds.
	if (await vscode.window.showErrorMessage(`${compilerFile} is older than the pulled Strict.`, build, 'Start anyway') !== build) {
		return true;
	}
	strictBuild ??= onBuild().then(() => exitCode(() => execute({ type: 'strict', command: 'build', file: root })))
		.then((code) => code === 0).finally(() => strictBuild = undefined);
	const isBuilt = await strictBuild;
	if (!isBuilt) {
		void vscode.window.showErrorMessage('Not started, the pulled Strict could not be built, see the terminal.');
	}
	return isBuilt;
}

/** Runs a task to its end, undefined when its process did not start. */
async function exitCode(start: () => Promise<vscode.TaskExecution | undefined>): Promise<number | undefined> {
	const codes = new Map<vscode.TaskExecution, number | undefined>();
	let changed = () => {};
	const listeners = [
		vscode.tasks.onDidEndTaskProcess((event) => { codes.set(event.execution, event.exitCode); changed(); }),
		vscode.tasks.onDidEndTask(({ execution }) => { codes.set(execution, codes.get(execution)); changed(); })
	];
	try {
		const execution = await start();
		while (execution && !codes.has(execution)) {
			await new Promise<void>((resolve) => changed = resolve);
		}
		return execution && codes.get(execution);
	} finally {
		listeners.forEach((listener) => listener.dispose());
	}
}

/** Shows the red tests a build left to the background: beside the program it is for, else after a program that built itself. */
function afterTask(task: vscode.Task, code: number | undefined): void {
	const definition = task.definition as StrictTask;
	const root = strictRoot();
	if (!root || definition.type !== 'strict') {
		return;
	}
	const { source, cwd } = strictCommand(definition, root, task.scope);
	// strict build in the Strict folder runs no tests.
	if (definition.command ? code === 0 && testsLater(definition) && normalizeFsPath(source) !== normalizeFsPath(root) : !justBuilt.delete(source)) {
		void showLastTests?.(cwd);
	}
}

/** `strict update` on the folder (else the workspace folder of the current file or the first one). */
async function updatePackages(uri?: vscode.Uri): Promise<void> {
	const editor = vscode.window.activeTextEditor;
	const folder = uri ?? (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri) ??
		vscode.workspace.workspaceFolders?.[0]?.uri;
	if (folder) {
		await execute({ type: 'strict', command: 'update', file: folder.fsPath }, vscode.workspace.getWorkspaceFolder(folder));
	}
}

async function execute(definition: StrictTask, scope?: vscode.WorkspaceFolder): Promise<vscode.TaskExecution | undefined> {
	const task = await runTask(definition, scope);
	return task && vscode.tasks.executeTask(task);
}

/** Name, arguments and folder of a task (see taskCommand), its file and the folder it is relative to. */
function strictCommand(definition: StrictTask, root: string, scope?: vscode.WorkspaceFolder | vscode.TaskScope) {
	const folder = typeof scope === 'object' ? scope.uri.fsPath : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	return { ...taskCommand(definition, folder ?? root, rootSearch()[1], root), folder,
		source: path.resolve(folder ?? root, definition.file) };
}

/** `strict` task, also usable in tasks.json: { "type": "strict", "file": "Examples/FizzBuzz.strict", "args": [] }, with
 * "command": "test", "check", "build" or "update" strict runs that on the file or folder instead of its Run method, "run"
 * runs it on the VM in its own process, so ending the task ends the program and its window (see runsBesideServer). Problems
 * ($strict) only when strict runs in the workspace folder they are read relative to, terminal links in any folder of the window.
 * Failed tests are no problems of a build or program that leaves them to the background, showLastTests marks these. */
async function runTask(definition: vscode.TaskDefinition, scope?: vscode.WorkspaceFolder | vscode.TaskScope): Promise<vscode.Task | undefined> {
	const root = strictRoot();
	if (!root) {
		void vscode.window.showErrorMessage(notFound);
		return undefined;
	}
	const { name, args, cwd, folder, source } = strictCommand(definition as StrictTask, root, scope);
	const strict = path.join(root, compilerFile);
	const isLater = !definition.command || testsLater(definition as StrictTask);
	// The editor marks errors itself, those of a program are read and opened in its terminal.
	const matcher = definition.command === 'run' ? [] : !isLater || !await hasLastTests(root) ? '$strict' : definition.command ? '$strict-build' : '$strict-run';
	const hasFolder = !!vscode.workspace.workspaceFolders?.length;
	const env: Record<string, string> = { ...androidEnvironment(), ...(isLater ? {} : withoutLastTests),
		...(definition.command === 'run' && !(hasFolder && await runsBesideServer(root, source)) ? { STRICT_SERVER: '0' } : {}) };
	const game = !definition.command ? nativeGame(source) : undefined;
	const execution = game ? new vscode.CustomExecution(async () => processTerminal(strict,
		['build', strictPath(cwd, source)], cwd, { ...game, args: definition.args as string[] ?? [] }))
		: hasFolder ? new vscode.ProcessExecution(strict, args, { cwd, env })
			: new vscode.CustomExecution(async () => processTerminal(strict, args, cwd, undefined, env));
	const task = new vscode.Task(definition, scope ?? vscode.TaskScope.Workspace, name, 'strict', execution,
		folder && normalizeFsPath(folder) === normalizeFsPath(cwd) ? matcher : []);
	task.presentationOptions = { clear: true, showReuseMessage: false };
	task.group = definition.command === 'test' ? vscode.TaskGroup.Test
		: definition.command === 'build' ? vscode.TaskGroup.Build : undefined;
	return task;
}

/** strict.androidNdkPath and strict.androidSdkPath as the variables the Android build reads, when set. */
function androidEnvironment(): Record<string, string> {
	const settings = vscode.workspace.getConfiguration('strict');
	const ndk = settings.get<string>('androidNdkPath');
	const sdk = settings.get<string>('androidSdkPath');
	return { ...(ndk ? { ANDROID_NDK_ROOT: ndk, ANDROID_NDK_HOME: ndk } : {}),
		...(sdk ? { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk } : {}) };
}

// Folderless windows need a pseudoterminal. Only Ctrl+C input is supported; file links are unresolved.
/** Terminal showing what file prints when run with args in cwd, it closes with the exit code, closing it stops file. A program
 * to run next makes file its build, tests wait until that ended, those the build left to the background run beside the program. */
function processTerminal(file: string, args: string[], cwd: string,
	next?: { file: string; args: string[]; cwd: string }, env?: Record<string, string>): vscode.Pseudoterminal {
	const write = new vscode.EventEmitter<string>();
	const close = new vscode.EventEmitter<number>();
	let child: ChildProcess | undefined;
	let stopped = false;
	const stop = () => { stopped = true; if (child) { stopProcess(child); } };
	const launch = (program: string, arguments_: string[], directory: string, follow?: typeof next) => {
		const release = follow && holdTests?.();
		child = startProcess(program, arguments_, directory, follow ? undefined : env);
		const show = (text: string) => write.fire(text.replace(/\r?\n/g, '\r\n'));
		child.stdout?.setEncoding('utf8').on('data', show);
		child.stderr?.setEncoding('utf8').on('data', show);
		child.on('error', (error) => { show(`${error.message}\n`); release?.(); });
		child.on('close', (code) => {
			release?.();
			if (!stopped && code === 0 && follow) {
				launch(follow.file, follow.args, follow.cwd);
				void showLastTests?.(cwd);
			} else {
				close.fire(code ?? 1);
			}
		});
	};
	return {
		onDidWrite: write.event, onDidClose: close.event, close: stop, handleInput: (data) => data.includes('\x03') && stop(),
		open: () => launch(file, args, cwd, next)
	};
}

const memoryRetryMs = 2000;
const compilerLookMs = 2000;
/** Saves replace the check of their folder for this long, then it finishes first: saving faster than it runs would hide its
 * findings until a pause. */
const replaceCheckMs = 5000;

/** Runs inline tests (`test`) and validators (`check`) with the newest strict compiler, several processes at once. The file in
 * front of the user goes first and alone, everything else only once it is green, then the status bar points to the next problem. */
class NativeTester implements ScrunchTester, vscode.Disposable {
	private readonly checks = vscode.languages.createDiagnosticCollection('strict');
	private readonly crashes = vscode.languages.createDiagnosticCollection('strict tests');
	private readonly nextStatus = vscode.window.createStatusBarItem('strict.next', vscode.StatusBarAlignment.Left, 99);
	private readonly files = new Set<string>();
	/** Whether all tests of a file passed in its last run or cached result. */
	private readonly outcomes = new Map<string, boolean>();
	/** Failed files tested again alone once in front of the user, their failure came from the cache or a run beside others: a
	 * test over its time budget while many ran at once may pass alone. */
	private readonly retests = new Set<string>();
	private readonly queue = new Set<string>();
	private readonly aborts = new Map<string, AbortController>();
	private readonly waiting = new Map<string, Array<() => void>>();
	private readonly withLines = new Set<string>();
	/** Files whose values were asked for since their last test. */
	private readonly valued = new Set<string>();
	/** The running value trace of each file, its next test ends it. */
	private readonly traces = new Map<string, AbortController>();
	private readonly slowValues = new SlowValues();
	/** Waits for the tests of the last build in each project folder, the next build ends it. */
	private readonly lastTests = new Map<string, AbortController>();
	/** Files changed since their last finished test. */
	private readonly edited = new Set<string>();
	private redTests: AbortController | undefined;
	private running = 0;
	/** The folder `strict check` runs for, one at a time beside the tests. */
	private checking: string | undefined;
	/** When the first check of a folder started that saves replaced since, until one finishes. */
	private readonly checkStarts = new Map<string, number>();
	private memoryTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly refreshStatus = atMostEvery(statusMs, () => void vscode.commands.executeCommand(refreshStatusCommand));
	private readonly showNextSoon = atMostEvery(statusMs, () => this.showNext(this.focus()));
	private lastFocus = '';
	private readonly compilerTimer = setInterval(() => this.followCompiler(), compilerLookMs);
	private compilerVersion = 0;
	private wasReplaced = false;
	private holds = 0;
	private revision = 0;
	private readonly failedStamps = new Map<string, Promise<string>>();
	private readonly checked = new Map<string, vscode.Diagnostic[]>();
	private readonly cache: Record<string, { stamp: string; run: StrictRun; values?: LineValue[] }>;
	private saveTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly scrunch: () => ScrunchController, private readonly memento: vscode.Memento,
		private readonly onNewCompiler?: () => void) {
		this.cache = memento.get('strict.testResults', {});
	}
	private failedStamp(root: string, project: string): Promise<string> {
		const stamp = this.failedStamps.get(project) ?? failedInputs(project, root).catch(() => '');
		this.failedStamps.set(project, stamp);
		return stamp;
	}
	private saveCache(): void {
		if (this.saveTimer) { clearTimeout(this.saveTimer); }
		this.saveTimer = setTimeout(() => { this.saveTimer = undefined; void this.memento.update('strict.testResults', this.cache); }, 500);
	}

	public dispose(): void {
		clearInterval(this.compilerTimer);
		clearTimeout(this.memoryTimer);
		this.aborts.forEach((abort) => abort.abort());
		this.traces.forEach((trace) => trace.abort());
		this.lastTests.forEach((last) => last.abort());
		if (this.saveTimer) { clearTimeout(this.saveTimer); void this.memento.update('strict.testResults', this.cache); }
		this.checks.dispose();
		this.crashes.dispose();
		this.nextStatus.dispose();
	}

	/** Tests what waited while an install replaced strict, the file in front of the user and any red files with the new one. */
	private followCompiler(): void {
		lookAtCompiler();
		const isNew = compiler.version !== this.compilerVersion;
		this.compilerVersion = compiler.version;
		if (isNew && compiler.root) {
			output.appendLine(`New ${path.join(compiler.root, compilerFile)}`);
			this.failedStamps.clear();
			this.onNewCompiler?.();
			const focus = this.focus();
			const red = [...this.files].filter((file) => this.outcomes.get(file) === false ||
				(this.crashes.get(vscode.Uri.file(file))?.length ?? 0) > 0 ||
				(this.checks.get(vscode.Uri.file(file))?.some(isError) ?? false));
			const entries = [...new Set([
				...focus ? [focus, path.dirname(focus)] : [],
				...red,
				...red.map((file) => path.dirname(file))
			])];
			if (entries.length > 0) {
				this.enqueue(entries, true);
			} else {
				this.refreshStatus();
				this.next();
			}
		} else if (compiler.isReplaced !== this.wasReplaced) {
			this.next();
		}
		this.wasReplaced = compiler.isReplaced;
	}

	/** Whether an install replaced strict during a run started with version of it, its failure says nothing then. */
	private isInterrupted(run: StrictRun, version: number): boolean {
		if (run.exitCode === 0) {
			return false;
		}
		lookAtCompiler();
		return compiler.isReplaced || compiler.version !== version;
	}

// On-demand files run at startup only when their bytecode is newer than their source. Dependencies can invalidate it.
	public async testAll(files: string[]): Promise<void> {
		files.forEach((file) => this.files.add(file));
		const automatic: string[] = [];
		await inSlices(files, (file) => {
			if (!this.isOnDemand(file) || isNewer(strictBinaryPath(file), file)) {
				automatic.push(file);
			}
		});
		const root = strictRoot();
		const revision = this.revision;
		const projects = new Set(automatic.filter((file) => (this.cache[file]?.run.exitCode ?? 0) !== 0).map(projectOf));
		const failed = new Map(root ? await Promise.all([...projects].map(async (project) =>
			[project, await this.failedStamp(root, project)] as const)) : []);
		const stamps = new Map<string, string>();
		const stale: string[] = [];
		let known = revision;
		await inSlices(automatic, (file) => {
			if (known !== this.revision) {
				known = this.revision;
				stamps.clear();
			}
			if (this.files.has(file) && !(root && this.showStored(file, root, stamps, known === revision ? failed : undefined))) {
				stale.push(file);
			}
		});
		this.enqueue([...new Set(stale.map((file) => path.dirname(file))), ...stale]);
	}

	/** Shows the stored result of file when nothing it was tested with changed since, stamps are the files read for it. */
	private showStored(file: string, root: string, stamps: Map<string, string>, failed: Map<string, string> | undefined): boolean {
		let saved = this.cache[file];
		const stamp = cachedInputs(file, projectOf(file), path.join(root, compilerFile), stamps);
		if (stamp && (!saved || saved.stamp !== stamp)) {
			saved = this.cache[file] = { stamp, run: { exitCode: 0, output: `All tests passed in ${file}\n`, durationMs: 0 } };
			this.saveCache();
		}
		if (!saved || !saved.stamp || saved.stamp !== (saved.run.exitCode === 0 ? stamp : failed?.get(projectOf(file)))) {
			return false;
		}
		const results = testResults(readText(file), vscode.Uri.file(file).toString(), saved.run).map((result) => ({ ...result, cached: true }));
		this.outcomes.set(file, results.every((result) => result.state === 1));
		if (!this.outcomes.get(file)) {
			this.retests.add(file);
		}
		this.scrunch().applyResults(file, results);
		this.valued.add(file);
		if (saved.values) { this.scrunch().applyValues(file, saved.values); }
		return true;
	}

	private isOnDemand(file: string): boolean {
		return isOnDemand(vscode.workspace.asRelativePath(file, false),
			vscode.workspace.getConfiguration('strict').get<string[]>('onDemandFolders', []));
	}

	/** Tests every file, Strict answers from its caches for unchanged ones, their last measured times stay. */
	public timeAll(): Promise<void> {
		return this.retest([...this.files]);
	}

	/** Tests files first, Strict only runs what changed since its tests passed (obj/Name.<version>.strictbinary), withLines natively
	 * counting each line (`strict test <file> lines`), resolves when the runs started for them finished. Aborting stops the
	 * runs started for this call, a file still queued is tested later like any other change. */
	public async retest(files: string[], signal?: AbortSignal, withLines = false): Promise<void> {
		if (!strictRoot()) {
			return;
		}
		const finished = new Set<string>();
		const own = new Map<string, () => void>();
		const done = Promise.all(files.map((file) => new Promise<void>((resolve) => {
			own.set(file, () => {
				finished.add(file);
				resolve();
			});
			this.waiting.set(file, [...this.waiting.get(file) ?? [], own.get(file)!]);
		})));
		const stop = () => own.forEach((resolve, file) => {
			const waiting = this.waiting.get(file) ?? [];
			if (waiting.includes(resolve)) {
				this.waiting.set(file, waiting.filter((other) => other !== resolve));
				this.withLines.delete(file);
			} else if (!finished.has(file)) {
				this.aborts.get(file)?.abort();
			}
			resolve();
		});
		signal?.addEventListener('abort', stop, { once: true });
		files.forEach((file) => {
			this.files.add(file);
			if (withLines) {
				this.withLines.add(file);
			}
		});
		this.enqueue(files, true);
		await done;
		signal?.removeEventListener('abort', stop);
	}

	/** Tests changed files, then all using them or a deleted one. Every file is read once: a git pull changes hundreds. Files with
	 * unsaved text are not tested themselves, the lines of the results would be those of the disk. */
	public async changed(changed: string[], deleted: string[] = [], unsaved: string[] = []): Promise<void> {
		this.revision++; this.failedStamps.clear();
		changed.forEach((file) => this.edited.add(file));
		const added = changed.filter((file) => !this.files.has(file));
		changed.forEach((file) => this.files.add(file));
		deleted.forEach((file) => this.forget(file));
		const tested = changed.filter((file) => !unsaved.includes(file));
		const first = [...tested, ...new Set([...changed, ...deleted].map((file) => path.dirname(file)))];
		this.enqueue(first, true);
		const sources = new Map(await manyAtOnce([...this.files], async (file) =>
			[file, await fs.promises.readFile(file, 'utf8').catch(() => '')] as const));
		const known = [...changed.filter((file) => !added.includes(file)), ...deleted];
		const uses = (file: string) => this.outcomes.get(file) && isNewer(strictBinaryPath(file), file) ? usesSource(file, ...known) : undefined;
		const affected = [...known.length > 0 ? await affectedFiles(known, sources, uses) : [],
			...added.length > 0 ? await dependents(added, sources) : []];
		const others = [...new Set(affected)].filter((file) => this.files.has(file) && !changed.includes(file) && !this.isOnDemand(file));
		this.enqueue([...first.filter((entry) => this.queue.has(entry)), ...others], true);
	}

	private forget(file: string): void {
		this.aborts.get(file)?.abort();
		this.traces.get(file)?.abort();
		this.queue.delete(file);
		this.files.delete(file);
		this.edited.delete(file);
		this.outcomes.delete(file);
		this.retests.delete(file);
		delete this.cache[file]; this.saveCache();
		this.checks.delete(vscode.Uri.file(file)); this.checked.delete(normalizeFsPath(file));
		this.crashes.delete(vscode.Uri.file(file));
	}

// Filename-only stack frames cannot resolve types in other folders without a project-relative path.
	/** File of a stack frame Strict printed for the test of file: next to file, in its project or in the base types. */
	public frameFile(printed: string, file: string): string {
		const root = strictRoot();
		return resolveIn(printed, [path.dirname(file), projectOf(file), ...root ? [root] : []]);
	}

	public async run(uri: vscode.Uri, methodName: string, signal?: AbortSignal): Promise<void> {
		const root = strictRoot();
		const source = readText(uri.fsPath);
		const method = discoverStrictTests(source).find((item) => item.name === methodName);
		if (!root || !method || methodName !== 'Run' && !isSlowHeader(method.header)) {
			throw new Error(root ? 'Select one Run or Slow method' : notFound);
		}
		const project = projectOf(uri.fsPath);
		const file = strictPath(project, uri.fsPath);
		const args = methodName === 'Run' ? [file] : ['test', file, rootArgument(project, root), methodName,
			...isNativeHeader(method.header) ? ['native'] : []];
		const result = await runStrict(root, args, { signal, cwd: project, timeoutMs: 0 });
		const results = testResults(source, uri.toString(), result);
		results.forEach((notification) => this.scrunch().applyResult(notification));
		const isFailed = result.exitCode !== 0;
		this.scrunch().applyResult({
			lineNumber: method.lineNumber, state: isFailed ? 0 : 1, uri: uri.toString(), methodName,
			consoleOutput: result.output, durationMs: result.durationMs,
			message: isFailed ? `Exit code ${result.exitCode}` : undefined
		});
	}

	/** Starts the tests and value traces that waited while VS Code was in the background. */
	public resume(): void {
		this.next();
		this.showValues();
	}

	/** Stops running tests and starts none until the returned function is called (a build replaces files tests use, which
	 * crashed them with exit code 127 and slowed both down). Interrupted files are tested again afterwards. */
	public hold(): () => void {
		const interrupted = [...this.aborts.keys()];
		this.holds++;
		this.aborts.forEach((abort) => abort.abort());
		this.lastTests.forEach((last) => last.abort());
		let released = false;
		return () => {
			if (released) { return; }
			released = true;
			this.holds--;
			this.enqueue(interrupted);
			this.showValues();
		};
	}

	/** Waits for the tests the last build in project left to the background and tells about red ones. Testing their files marks
	 * them like every failed test until they are green. */
	public async showLastTests(project: string): Promise<void> {
		const root = strictRoot();
		this.lastTests.get(project)?.abort();
		const abort = new AbortController();
		this.lastTests.set(project, abort);
		if (!root || !await hasLastTests(root) || abort.signal.aborted) {
			return;
		}
		const version = compiler.version;
		const run = await runLastTests(root, project, abort.signal);
		if (abort.signal.aborted || this.isInterrupted(run, version) || run.exitCode === 0) {
			return;
		}
		const { failures, untested } = lastFailures(run.output, project);
		const known = new Map([...this.files].map((file) => [normalizeFsPath(file), file]));
		const red = [...new Set([...failures.map((failure) => failure.file), ...untested.filter((file) => !this.isOnDemand(file))].
			map((file) => known.get(normalizeFsPath(file)) ?? file))];
		void this.retest(red.filter((file) => this.outcomes.get(file) !== false));
		if (failures.length === 0) {
			output.appendLine(`Tests of the last build in ${project}:\n${run.output}`);
			return;
		}
		await this.tellFailures(failures);
	}

	/** Tells about red tests in project once the edited files and the just saved ones are tested, their marks are shown anyway. */
	public async showRedTests(project: string, saved: string[]): Promise<void> {
		this.redTests?.abort();
		const abort = this.redTests = new AbortController();
		const files = new Map([...this.edited, ...saved].map((file) => [normalizeFsPath(file), file]));
		await this.retest([...files.values()].filter((file) => projectOf(file) === project));
		if (!abort.signal.aborted) {
			await this.tellFailures(this.scrunch().failedTests().filter((failed) => projectOf(failed.file) === project));
		}
	}

	/** One short message about failures, its button opens the first one. */
	private async tellFailures(failures: Array<{ file: string; line: number; message: string }>): Promise<void> {
		const [first] = failures;
		if (!first) {
			return;
		}
		const show = 'Show';
		const text = `${path.basename(first.file)}:${first.line + 1}: ${first.message}`;
		if (await vscode.window.showWarningMessage(failures.length === 1 ? `Test failed in ${text}` :
			`${failures.length} tests failed, first ${text}`, show) === show) {
			await vscode.window.showTextDocument(vscode.Uri.file(first.file), { selection: new vscode.Range(first.line, 0, first.line, 0) });
		}
	}

	public isHeld(): boolean {
		return this.holds > 0;
	}

	private enqueue(entries: string[], first = false): void {
		const waiting = first ? [...this.queue] : [];
		if (first) {
			this.queue.clear();
		}
		for (const entry of [...entries, ...waiting]) {
			this.queue.add(entry);
		}
		if (this.checking && entries.includes(this.checking) &&
			Date.now() - (this.checkStarts.get(this.checking) ?? 0) < replaceCheckMs) {
			this.aborts.get(this.checking)?.abort();
		}
		this.next();
	}

	/** The tested .strict file of the active editor. */
	private focus(): string | undefined {
		const document = vscode.window.activeTextEditor?.document;
		const key = document?.languageId === 'strict' ? normalizeFsPath(document.uri.fsPath) : undefined;
		if (!key || this.files.has(this.lastFocus) && normalizeFsPath(this.lastFocus) === key) {
			return key && this.lastFocus;
		}
		const focus = [...this.files].find((file) => normalizeFsPath(file) === key);
		this.lastFocus = focus ?? '';
		return focus;
	}

	/** Whether focus is still tested, failed or has check issues. */
	private stateOf(focus: string | undefined): 'testing' | 'red' | 'green' {
		return !focus ? 'green' : this.queue.has(focus) || this.aborts.has(focus) ? 'testing' :
			this.outcomes.get(focus) === false || this.checks.get(vscode.Uri.file(focus))?.some(isError) ? 'red' : 'green';
	}

	private next(): void {
		const root = strictRoot();
		this.refreshStatus();
		const slots = testProcesses(vscode.workspace.getConfiguration('strict').get<number>('parallelTests', 0), os.cpus().length, memoryNow());
		clearTimeout(this.memoryTimer);
		this.memoryTimer = undefined;
		const focus = this.focus();
		if (focus && this.retests.delete(focus)) {
			this.queue.add(focus);
		}
		const requested = this.waiting.size > 0 ? [...this.queue].filter((entry) => this.waiting.has(entry)) : [];
		for (const entry of new Set([...focusedQueue([...this.queue], focus, this.stateOf(focus)), ...requested])) {
			const isCheck = !entry.endsWith('.strict');
			if (!root || compiler.isReplaced || this.holds || slots === 0 || this.running >= slots && this.checking) {
				break;
			}
			if (isCheck ? this.checking : this.running >= slots) {
				continue;
			}
			this.queue.delete(entry);
			if (isCheck) {
				this.checking = entry;
				this.checkStarts.set(entry, this.checkStarts.get(entry) ?? Date.now());
			} else {
				this.running++;
				this.traces.get(entry)?.abort();
				this.valued.delete(entry);
			}
			const waiters = this.waiting.get(entry) ?? [];
			this.waiting.delete(entry);
			const abort = new AbortController();
			this.aborts.get(entry)?.abort();
			this.aborts.set(entry, abort);
			void (isCheck ? this.check(root, entry, abort.signal) : this.test(root, entry, abort.signal)).finally(() => {
				if (this.aborts.get(entry) === abort) {
					this.aborts.delete(entry);
				}
				waiters.forEach((resolve) => resolve());
				if (isCheck) {
					this.checking = undefined;
					if (!abort.signal.aborted) {
						this.checkStarts.delete(entry);
					}
				} else {
					this.running--;
				}
				this.next();
				if (!isCheck) {
					this.showValues();
				}
			});
		}
		if (slots === 0 && this.running === 0 && !this.checking && this.queue.size > 0 && root && !this.holds) {
			this.memoryTimer = setTimeout(() => this.next(), memoryRetryMs);
			this.nextStatus.text = '$(watch) Tests wait for memory';
			this.nextStatus.tooltip = `${(os.freemem() / 2 ** 30).toFixed(1)} GB are free, tests start again when more is.`;
			this.nextStatus.command = 'workbench.view.testing.focus';
			this.nextStatus.show();
			return;
		}
		this.showNextSoon();
	}

	/** Once everything ran and focus is green: the next problem elsewhere in the status bar, a click opens it. */
	private showNext(focus: string | undefined): void {
		if (this.memoryTimer) {
			return;
		}
		if (compiler.isReplaced) {
			this.nextStatus.text = `$(sync~spin) ${compilerFile} is being replaced`;
			this.nextStatus.tooltip = 'Tests start again with the new one.';
			this.nextStatus.command = undefined;
			this.nextStatus.show();
			return;
		}
		if (this.running > 0 || this.checking || this.queue.size > 0 || this.stateOf(focus) !== 'green') {
			this.nextStatus.hide();
			return;
		}
		const problems: Problem[] = [];
		const add = (collection: vscode.DiagnosticCollection, kind: Problem['kind']) => collection.forEach((uri, diagnostics) =>
			diagnostics.filter(isError).forEach((diagnostic) => {
				const where = diagnostic.relatedInformation?.[0]?.location ?? new vscode.Location(uri, diagnostic.range);
				problems.push({ file: where.uri.fsPath, line: where.range.start.line, message: diagnostic.message, kind });
			}));
		add(this.crashes, 'crash');
		add(this.checks, 'check');
		const all = problems.concat(this.scrunch().failedTests());
		const problem = nextProblem(all, focus);
		if (!problem) {
			this.nextStatus.hide();
			return;
		}
		const files = new Set(all.map((other) => normalizeFsPath(other.file))).size;
		this.nextStatus.text = `$(arrow-right) ${path.basename(problem.file)}:${problem.line + 1}`;
		this.nextStatus.tooltip = `Next problem to fix (${files} files have problems): ${problem.message.split('\n')[0]}`;
		this.nextStatus.command = { command: 'vscode.open', title: 'Open next problem',
			arguments: [vscode.Uri.file(problem.file), { selection: new vscode.Range(problem.line, 0, problem.line, 0) }] };
		this.nextStatus.show();
	}

	private async test(root: string, file: string, signal?: AbortSignal): Promise<void> {
		const isFocused = file === this.focus();
		this.scrunch().setBusy(file, true);
		const withLines = this.withLines.delete(file);
		const revision = this.revision;
		const version = compiler.version;
		const project = projectOf(file);
		const lines = withLines ? [rootArgument(project, root), 'lines'] : [];
		const result = await runStrict(root, ['test', strictPath(project, file), ...lines, 'unit'], { signal, cwd: project,
			timeoutMs: vscode.workspace.getConfiguration('strict').get<number>('timeoutSeconds', 60) * 1000 });
		this.scrunch().setBusy(file, false);
		if (!this.files.has(file) || signal?.aborted) {
			return;
		}
		if (this.isInterrupted(result, version)) {
			this.queue.add(file);
			return;
		}
		this.edited.delete(file);
		const counts = withLines ? lineCounts(result.output, project) : undefined;
		if (counts?.length === 0) {
			output.appendLine(`${file}: coverage needs a native build of its tests, it failed:\n${result.output}`);
			void vscode.window.showErrorMessage(`Coverage of ${path.basename(file)} failed: ${result.output.trim().split(/\r?\n/)[0] ||
				`exit code ${result.exitCode}`}`);
			return;
		}
		const uri = vscode.Uri.file(file);
		const source = readText(file);
		const crash = crashText(result);
		const location = crash ? crashLocation(crash, project) : undefined;
		const isOwn = location !== undefined && normalizeFsPath(location.file) === normalizeFsPath(file);
		const diagnostic = crash && new vscode.Diagnostic(lineRange(source, isOwn ? location.line : 0), isOwn ? withoutLocation(crash) : crash,
			vscode.DiagnosticSeverity.Error);
		if (diagnostic) {
			diagnostic.source = testErrorSource;
			diagnostic.code = errorRule(crash!);
			if (location && !isOwn) {
				diagnostic.relatedInformation = [new vscode.DiagnosticRelatedInformation(new vscode.Location(
					vscode.Uri.file(location.file), new vscode.Position(location.line, 0)), crash.split('\n')[0])];
			}
		}
		afterTyping(`crashes ${file}`, () => {
			setChanged(this.crashes, uri, diagnostic ? [diagnostic] : []);
			this.showChecks(uri);
			this.showNextSoon();
		});
		if (crash) {
			output.appendLine(`${file}: ${crash}`);
		}
		const notifications = testResults(source, uri.toString(), result);
		const isPassed = !crash && notifications.every((notification) => notification.state === 1);
		this.outcomes.set(file, isPassed);
		if (isPassed || isFocused) {
			this.retests.delete(file);
		} else {
			this.retests.add(file);
		}
		if (!withLines) {
			const testsMs = notifications.reduce((total, notification) => total + (notification.durationMs ?? 0), 0);
			if (result.durationMs >= 1000) {
				output.appendLine(`${file}: strict test took ${(result.durationMs / 1000).toFixed(1)} s, its tests ${testsMs.toFixed(2)} ms`);
			}
			this.scrunch().setProcessTime(file, result.durationMs, testsMs);
		}
		this.scrunch().applyResults(file, notifications, counts);
		const stamp = result.exitCode === 0 ? cachedInputs(file, project, path.join(root, compilerFile))
			: revision === this.revision && result.exitCode > 0 && !crash ? await this.failedStamp(root, project) : undefined;
		if (result.exitCode !== 0 && (revision !== this.revision || signal?.aborted)) {
			delete this.cache[file]; this.saveCache();
		} else if (stamp) { this.cache[file] = { stamp, run: result }; this.saveCache(); } else { delete this.cache[file]; this.saveCache(); }
	}

	/** Hit counts and assigned values of the lines of each visible tested file, once per test of it. */
	public showValues(): void {
		const root = strictRoot();
		if (!vscode.window.state.focused) { return; }
		for (const file of new Set(vscode.window.visibleTextEditors.map((editor) => editor.document.uri.fsPath))) {
			const isTesting = this.queue.has(file) || this.aborts.has(file);
			if (root && !this.holds && this.files.has(file) && !this.valued.has(file) && !isTesting &&
				!this.slowValues.isPaused(file, compiler.version)) {
				this.valued.add(file);
				void this.values(root, file);
			}
		}
	}

	/** Traces a visible file for up to 20 s, the next test of it ends that. */
	private async values(root: string, file: string): Promise<void> {
		const project = projectOf(file);
		const version = compiler.version;
		const trace = new AbortController();
		this.traces.set(file, trace);
		const result = await runValues(root, strictPath(project, file), rootArgument(project, root), project, trace.signal);
		if (this.traces.get(file) === trace) {
			this.traces.delete(file);
		}
		if (trace.signal.aborted) {
			return;
		}
		if (/Timed out after \d+ s$/.test(result.output.trim())) {
			this.slowValues.add(file, version);
			output.appendLine(`${file}: its values take too long to show, next try in 10 minutes or when it or strict changes`);
		}
		const values = lineValues(result.output, project);
		this.scrunch().applyValues(file, values);
		const saved = this.cache[file];
		if (saved && saved.stamp === cachedInputs(file, project, path.join(root, compilerFile)) && result.exitCode === 0) {
			saved.values = values; this.saveCache();
		}
	}

	/** What the last check found in uri without the error its test already shows there. */
	private showChecks(uri: vscode.Uri): void {
		const crash = this.crashes.get(uri)?.find((diagnostic) => !diagnostic.relatedInformation);
		const isShown = (found: vscode.Diagnostic) => crash !== undefined && diagnosticCode(found) === diagnosticCode(crash) &&
			found.range.start.line === crash.range.start.line && crash.message.includes(issueTarget(found.message).split(' ')[0]);
		setChanged(this.checks, uri, (this.checked.get(normalizeFsPath(uri.fsPath)) ?? []).filter((found) => !isShown(found)));
	}

	private async check(root: string, folder: string, signal: AbortSignal): Promise<void> {
		const project = projectOf(folder);
		const version = compiler.version;
		const before = new Map(vscode.window.visibleTextEditors.map(({ document }) =>
			[normalizeFsPath(document.uri.fsPath), readText(document.uri.fsPath)]));
		const result = await runCheck(root, strictPath(project, folder), project, signal);
		if (signal.aborted) {
			return;
		}
		if (this.isInterrupted(result, version)) {
			this.queue.add(folder);
			return;
		}
		if (!/^Validation issues: \d+$/m.test(result.output)) {
			output.appendLine(`Checking ${folder} failed with exit code ${result.exitCode}\n${result.output}`);
			return;
		}
		const issues = checkIssues(result.output, project).filter((issue) => issue.rule !== 'MethodAlreadyExists' ||
			vscode.workspace.getConfiguration('strict').get<boolean>('checkExistingMethods', true));
		const files = new Map([...this.files].filter((file) => normalizeFsPath(path.dirname(file)) === normalizeFsPath(folder)).
			concat(issues.map((issue) => issue.file)).map((file) => [normalizeFsPath(file), file]));
		afterTyping(`checks ${folder}`, () => {
			files.forEach((file, key) => {
				const uri = vscode.Uri.file(file);
				const source = readText(file);
				this.checked.set(key, issues.filter((issue) => normalizeFsPath(issue.file) === key).flatMap((issue) => {
					const line = movedLine(before.get(key) ?? source, source, issue.line);
					if (line === undefined) {
						return [];
					}
					const diagnostic = new vscode.Diagnostic(lineRange(source, line), issue.target,
						issue.isHint ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Error);
					diagnostic.code = issue.rule;
					return polishDiagnostic(diagnostic, uri, root);
				}));
				this.showChecks(uri);
			});
			this.next();
		});
	}
}

/** Sets diagnostics of uri only when they differ from the shown ones, setting the same again redraws them and the Testing view. */
function setChanged(collection: vscode.DiagnosticCollection, uri: vscode.Uri, diagnostics: vscode.Diagnostic[]): void {
	const text = (items: readonly vscode.Diagnostic[]) => JSON.stringify(items.map((item) => [item.range, item.message, item.code,
		item.relatedInformation?.map((related) => [related.location.uri.toString(), related.location.range])]));
	if (text(collection.get(uri) ?? []) !== text(diagnostics)) {
		collection.set(uri, diagnostics);
	}
}

/** Hints about speed are neither red nor the next problem. */
function isError(diagnostic: vscode.Diagnostic): boolean {
	return diagnostic.severity === vscode.DiagnosticSeverity.Error;
}

function isNewer(file: string, than: string): boolean {
	try {
		return fs.statSync(file).mtimeMs >= fs.statSync(than).mtimeMs;
	} catch {
		return false;
	}
}

function readText(file: string): string {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return '';
	}
}

function lineRange(source: string, line: number): vscode.Range {
	return new vscode.Range(line, 0, line, source.split(/\r?\n/)[line]?.length ?? 0);
}
