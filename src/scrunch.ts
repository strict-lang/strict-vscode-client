import {
	CancellationToken,
	commands,
	Diagnostic,
	Disposable,
	FileCoverage,
	FileSystemWatcher,
	languages,
	Location,
	MarkdownString,
	Memento,
	Position,
	QuickPickItem,
	Range,
	RelativePattern,
	StatementCoverage,
	StatusBarAlignment,
	StatusBarItem,
	TestController,
	TestItem,
	TestMessage,
	TestMessageStackFrame,
	TestRun,
	TestRunProfileKind,
	TestRunRequest,
	TestTag,
	tests,
	Uri,
	window,
	workspace
} from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { afterTyping, DecorationController, slowTestMilliseconds } from './decorations';
import { gitIgnored, LineCount, LineValue, Problem } from './nativeCompiler';
import { excludedFolders, isIgnoredBy, normalizeFsPath } from './paths';
import { ChangedFiles } from './scrunchCache';
import { discoverStrictTests, DiscoveredMethod, typeNameFromPath } from './scrunchDiscover';
import {
	enrichNotification,
	groupByMethod,
	isManualMethod,
	isSlow,
	lineBelongsTo,
	lineCoverageMarks,
	methodOf,
	MethodSummary,
	OutdatedFiles,
	remember,
	shouldExecuteManual,
	manualResults,
	slowestTests,
	testIds,
	TimingHistory,
	visibleMethods
} from './scrunchModel';
import { atMostEvery, inSlices, manyAtOnce } from './slices';
import {
	formatDuration,
	formatErrorSummary,
	formatMethodOutput,
	MethodOutput,
	methodLine,
	parseDiscrepancy,
	parseStackFrames,
	TestRunnerNotification,
	unprintedOutput
} from './testResults';

const skippedNames = ['bin', 'obj', 'node_modules', '.git'];
const timingsKey = 'strict.scrunch.timings';
/** A type whose `strict test` (start, compile, tests, exit) takes this long is shown as slow, most take 30-250 ms. */
const slowProcessMs = 1000;
/** Source of the errors `strict test` reports (ParsingFailed, TypeNotFound, crashes), the only errors failing tests. */
export const testErrorSource = 'strict test';

/** More changes at once are collected until none came for manyChangesMs, git writes its files one after another. */
const manyChanges = 10;
const manyChangesMs = 250;

export type ScrunchTester = {
	testAll(files: string[]): Promise<void>;
	retest(files: string[], signal?: AbortSignal, withLines?: boolean): Promise<void>;
	run(uri: Uri, methodName: string, signal?: AbortSignal): Promise<void>;
	changed(changed: string[], deleted: string[], unsaved: string[]): Promise<void>;
	frameFile(printed: string, file: string): string;
};

export class ScrunchController implements Disposable {
	private readonly controller: TestController;
	private readonly watchers: FileSystemWatcher[] = [];
	private readonly results = new Map<string, Map<number, TestRunnerNotification>>();
	private readonly methods = new Map<string, DiscoveredMethod[]>();
	private readonly changedFiles = new ChangedFiles();
	/** What happened to files since the last applyChanges. */
	private readonly changes = new Map<string, 'saved' | 'changed' | 'deleted'>();
	private applying: Promise<void> | undefined;
	/** Files that changed on disk while the editor had unsaved text of them, tested once that is saved or discarded. */
	private readonly unsaved = new Set<string>();
	private readonly outdated = new OutdatedFiles();
	private publishTimer: ReturnType<typeof setTimeout> | undefined;
	/** Fingerprints of the results each file was last published with, only changed files are published again. */
	private readonly published = new Map<string, string>();
	/** Whether the next publish shows all files again. */
	private isNewResult = false;
	/** The running publish, the next one waits for it. */
	private publishing = Promise.resolve();
	/** What git ignores per workspace folder (uri), a file counts for the innermost folder holding it. */
	private ignored = new Map<string, Set<string>>();
	private userRunDepth = 0;
	private readonly manualTag = new TestTag('scrunch.manual');
	private readonly slowTag = new TestTag('slow');
	private readonly disposables: Disposable[] = [];
	private readonly timings: TimingHistory;
	/** The names in timings per file, searching those of all files after each test took 2 ms. */
	private readonly timedTests = new Map<string, Set<string>>();
	private readonly status: StatusBarItem;
	private saveTimer: ReturnType<typeof setTimeout> | undefined;
	private busyFiles = 0;
	private readonly updateStatus = atMostEvery(250, () => this.showStatus());
	private readonly processTimes = new Map<string, { file: string; processMs: number; testsMs: number }>();
	private readonly lineCounts = new Map<string, Map<number, LineCount>>();
	private readonly values = new Map<string, Map<number, LineValue>>();
	private readonly coverageDetails = new WeakMap<FileCoverage, StatementCoverage[]>();

	constructor(private readonly decorations: DecorationController, private readonly tester: ScrunchTester,
		private readonly memento: Memento) {
		this.timings = memento.get<TimingHistory>(timingsKey, {});
		Object.keys(this.timings).forEach((name) => this.addTimed(name));
		this.status = window.createStatusBarItem('strict.scrunch', StatusBarAlignment.Left);
		this.status.name = 'SCrunch';
		this.status.command = 'workbench.view.testing.focus';
		this.disposables.push(this.status);
		this.controller = tests.createTestController('strict.scrunch', 'Types');
		this.controller.refreshHandler = () => this.discoverWorkspace();
		this.controller.createRunProfile('Run', TestRunProfileKind.Run,
			(request, token) => this.onRunRequest(request, token), true);
		this.controller.createRunProfile('Run Manual', TestRunProfileKind.Run,
			(request, token) => this.onRunRequest(request, token), false, this.manualTag);
		this.controller.createRunProfile('Coverage', TestRunProfileKind.Coverage,
			(request, token) => this.onRunRequest(request, token), true).loadDetailedCoverage = async (_run, coverage) =>
			this.coverageDetails.get(coverage) ?? [];
		this.disposables.push(this.controller);
		this.watchers.push(workspace.createFileSystemWatcher('**/*.strict'));
		for (const watcher of this.watchers) {
			this.disposables.push(watcher);
			watcher.onDidCreate((uri) => this.onDiskChange(uri));
			watcher.onDidChange((uri) => this.onDiskChange(uri));
			watcher.onDidDelete((uri) => this.onDiskChange(uri, 'deleted'));
		}
		this.disposables.push(workspace.onDidSaveTextDocument((document) => {
			if (document.languageId === 'strict' && workspace.getWorkspaceFolder(document.uri)) {
				this.onDiskChange(document.uri, 'saved');
			}
		}));
		this.disposables.push(workspace.onDidCloseTextDocument((document) => this.showDisk(document.uri)));
		this.disposables.push(workspace.onDidChangeTextDocument((event) => {
			if (!event.document.isDirty) {
				this.showDisk(event.document.uri);
			}
			const fileItem = event.document.languageId === 'strict' && event.document.isDirty
				? this.findFileItem(event.document.uri) : undefined;
			if (fileItem && this.outdated.add(keyOf(event.document.uri))) {
				this.controller.invalidateTestResults(fileItem);
			}
		}));
		this.disposables.push(languages.onDidChangeDiagnostics((event) => {
			for (const uri of event.uris) {
				if (uri.fsPath.toLowerCase().endsWith('.strict')) {
					this.applyDiagnostics(uri, languages.getDiagnostics(uri));
				}
			}
		}));
		void this.discoverWorkspace();
	}

	private addTimed(name: string): void {
		const key = name.slice(0, name.indexOf('|'));
		this.timedTests.set(key, (this.timedTests.get(key) ?? new Set()).add(name));
	}

	public dispose(): void {
		if (this.publishTimer) {
			clearTimeout(this.publishTimer);
		}
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			void this.memento.update(timingsKey, this.timings);
		}
		for (const item of this.disposables) {
			item.dispose();
		}
	}

	public setBusy(file: string, isBusy: boolean): void {
		const fileItem = this.findFileItem(Uri.file(file));
		if (fileItem) {
			fileItem.busy = isBusy;
		}
		this.busyFiles = Math.max(0, this.busyFiles + (isBusy ? 1 : -1));
		this.updateStatus();
		if (this.busyFiles === 0) {
			// once idle all types go into the newest result: the Testing summary counts only it, VS Code keeps only 128
			this.isNewResult = true;
			this.queuePublish();
		}
	}

	/** Time of the whole `strict test` of file next to its tests, start, compile and exit over 0.1 s show in its output. */
	public setProcessTime(file: string, processMs: number, testsMs: number): void {
		this.processTimes.set(keyOf(Uri.file(file)), { file, processMs, testsMs });
	}

	/** Passed, failed and slow tests of the last runs in the status bar, spinning while Strict runs. */
	private showStatus(): void {
		const all = [...this.results.values()].flatMap((byLine) => [...byLine.values()]).filter((result) => result.expression);
		const failed = all.filter((result) => result.state === 0).length;
		const open = all.filter((result) => result.state !== 0 && result.state !== 1).length;
		const slow = all.filter((result) => isSlow(result, slowTestMilliseconds())).length;
		this.status.text = `${this.busyFiles > 0 ? '$(sync~spin)' : '$(beaker)'} ${all.length - failed - open}` +
			`${failed > 0 ? ` $(error) ${failed}` : ''}${open > 0 ? ` $(warning) ${open}` : ''}` +
			`${slow > 0 ? ` $(watch) ${slow}` : ''}`;
		this.status.tooltip = new MarkdownString(`SCrunch: ${all.length - failed - open} tests passed, ${failed} failed, ` +
			`${open} too slow or not judged, ${slow} slow ` +
			`(from ${slowTestMilliseconds()} ms on)${this.busyFiles > 0 ? `, testing ${this.busyFiles} types` : ''}\n\n` +
			'[Show Testing view](command:workbench.view.testing.focus) · ' +
			'[Show slowest tests](command:strict-vscode-client.scrunch.slowestTests)');
		this.status.tooltip.isTrusted = { enabledCommands: ['workbench.view.testing.focus', 'strict-vscode-client.scrunch.slowestTests'] };
		if (this.methods.size > 0) {
			this.status.show();
		}
	}

	/** Publishes everything again, for example after strict.slowTestMilliseconds changed. */
	public republish(): void {
		this.isNewResult = true;
		this.queuePublish();
	}

	/** Every failed test of the last runs with its file and line. */
	public failedTests(): Problem[] {
		return [...this.results.values()].flatMap((byLine) => [...byLine.values()]).filter((result) => result.state !== 1 && result.uri)
			.map((result) => ({ file: Uri.parse(result.uri!).fsPath, line: result.lineNumber, message: result.message ?? 'failed',
				kind: 'test' as const }));
	}

	/** Results of one `strict test` of file replace its earlier test results (results of Run programs stay), the remembered
	 * times of tests it no longer has are dropped, so are the line counts of its last coverage run without new counts. */
	public applyResults(file: string, results: TestRunnerNotification[], counts?: LineCount[]): void {
		const uri = Uri.file(file);
		const key = keyOf(uri);
		this.lineCounts.set(key, new Map((counts ?? []).filter((count) => normalizeFsPath(count.file) === key).map((count) =>
			[count.line, count])));
		this.results.set(key, manualResults(this.results.get(key) ?? new Map(), this.methodsFor(uri)));
		const current = new Set(results.map((result) => `${key}|${result.expression}`));
		if (!results.some((result) => result.cached)) {
			this.timedTests.get(key)?.forEach((name) => {
				if (!current.has(name)) {
					delete this.timings[name];
					this.timedTests.get(key)!.delete(name);
				}
			});
		}
		results.forEach((result) => this.applyResult(counts ? { ...result, native: true } : result));
		this.refreshCoverage(uri);
	}

	/** Hit counts and assigned values of the lines of file from `strict test <file> <root> values`, shown after them. */
	public applyValues(file: string, values: LineValue[]): void {
		const uri = Uri.file(file);
		const key = keyOf(uri);
		this.values.set(key, new Map(values.filter((value) => normalizeFsPath(value.file) === key).map((value) =>
			[value.line, value])));
		this.refreshCoverage(uri);
	}

	public applyResult(message: TestRunnerNotification): void {
		const uri = this.parseUri(message.uri) ?? window.activeTextEditor?.document.uri;
		if (!uri) {
			return;
		}
		if (!this.methods.has(keyOf(uri))) {
			void this.discoverFile(uri).then(() => this.storeResult(uri, message));
			return;
		}
		this.storeResult(uri, message);
	}

	private storeResult(uri: Uri, message: TestRunnerNotification): void {
		const key = keyOf(uri);
		const enriched = enrichNotification(message, this.methods.get(key) ?? [],
			typeNameFromPath(uri.fsPath));
		const method = methodOf(this.methodsFor(uri), enriched);
		if (!method || (method.tests.length === 0 && !method.runnable)) {
			return;
		}
		let byLine = this.results.get(key);
		if (!byLine) {
			byLine = new Map();
			this.results.set(key, byLine);
		}
		const line = method.tests.length === 0 && (enriched.state !== 0 ||
			enriched.lineNumber === method.lineNumber)
			? enriched.lineNumber
			: method.tests.length === 0
				? method.lineNumber
				: enriched.lineNumber;
		const name = `${key}|${enriched.expression ?? line}`;
		const timed = remember(this.timings, name, enriched, slowTestMilliseconds());
		this.addTimed(name);
		this.saveTimer ??= setTimeout(() => {
			this.saveTimer = undefined;
			void this.memento.update(timingsKey, this.timings);
		}, 30000);
		byLine.set(line, { ...timed, lineNumber: line, uri: uri.toString() });
		if (!this.findFileItem(uri)?.children.get(idsOf(uri, method.header).method)) {
			this.ensureMethodItem(uri, method);
		}
		if (this.userRunDepth === 0) {
			this.queuePublish();
		}
	}

	public async showInTesting(): Promise<void> {
		const editor = window.activeTextEditor;
		const item = editor ? this.itemAt(editor.document.uri, editor.selection.active.line) : undefined;
		if (item) {
			await commands.executeCommand('vscode.revealTestInExplorer', item);
		}
		await commands.executeCommand('workbench.view.testing.focus');
	}

	public async showLineTests(): Promise<void> {
		const editor = window.activeTextEditor;
		if (!editor || editor.document.languageId !== 'strict') {
			return;
		}
		await this.showTestsForLine(editor.document.uri, editor.selection.active.line);
	}

	/** Types whose whole `strict test` is slow, then the tests that took longest in their last run, picking one opens it. */
	public async showSlowestTests(): Promise<void> {
		const processes = [...this.processTimes.values()].filter((time) => time.processMs >= slowProcessMs)
			.sort((left, right) => right.processMs - left.processMs).map((time) => ({
				label: `${formatDuration(time.processMs)}  strict test ${typeNameFromPath(time.file)}`,
				description: `its tests ${formatDuration(time.testsMs)}`, detail: 'start, compile, tests and exit of strict',
				test: { lineNumber: 0, state: 1, uri: Uri.file(time.file).toString() } as TestRunnerNotification
			}));
		const slowest = slowestTests([...this.results.values()].flatMap((byLine) => [...byLine.values()]), 100);
		const picked = await window.showQuickPick([...processes, ...slowest.map((test) => ({
			label: `${formatDuration(test.durationMs)}  ${test.expression ?? `line ${test.lineNumber + 1}`}`,
			description: [test.typeName, test.methodName].filter(Boolean).join('.'),
			detail: test.state === 0 ? 'failed' : undefined,
			test
		}))], { title: 'Slowest tests', placeHolder: slowest.length > 0 ? 'Open test' : 'No timed tests yet, save a .strict file' });
		const uri = picked?.test.uri ? this.parseUri(picked.test.uri) : undefined;
		if (uri) {
			const line = picked!.test.lineNumber;
			await window.showTextDocument(uri, { selection: new Range(line, 0, line, 0) });
		}
	}

	public async showResult(uriText: string, lineNumber: number): Promise<void> {
		const uri = this.parseUri(uriText);
		if (!uri) {
			return;
		}
		const message = this.results.get(keyOf(uri))?.get(lineNumber);
		if (!message) {
			await this.showTestsForLine(uri, lineNumber);
			return;
		}
		await this.revealTest(uri, message.lineNumber);
	}

	private async showTestsForLine(uri: Uri, lineNumber: number): Promise<void> {
		const mark = this.decorations.marksFor(uri.toString(), lineNumber);
		const testsForLine = mark?.tests ?? [];
		if (testsForLine.length === 0) {
			await this.revealTest(uri, lineNumber);
			return;
		}
		if (testsForLine.length === 1) {
			await this.revealTest(uri, testsForLine[0].lineNumber);
			return;
		}
		const picked = await window.showQuickPick(testsForLine.map((test) => testPick(test)), {
			title: 'Tests for this line',
			placeHolder: 'Show test result'
		});
		if (picked) {
			await this.revealTest(uri, picked.test.lineNumber);
		}
	}

	/** Tests every .strict file of the workspace git does not ignore (copied packages, artifacts and worktrees are no types). */
	public async discoverWorkspace(): Promise<void> {
		this.ignored = new Map(await Promise.all((workspace.workspaceFolders ?? []).map(async (folder) =>
			[folder.uri.toString(), await gitIgnored(folder.uri.fsPath)] as const)));
		const found = await Promise.all((workspace.workspaceFolders ?? []).map((folder) => workspace.findFiles(
			new RelativePattern(folder, '**/*.strict'),
			new RelativePattern(folder, excludedFolders(skippedNames, folder.uri.fsPath, this.ignored.get(folder.uri.toString())!)))));
		const files = [...new Map(found.flat().map((uri) => [uri.toString(), uri])).values()].filter((uri) => !this.isIgnored(uri));
		for (const uri of files) {
			await this.discoverFile(uri);
		}
		await this.tester.testAll(files.map((uri) => uri.fsPath));
	}

	private async discoverFile(uri: Uri): Promise<void> {
		if (this.isIgnored(uri)) {
			return;
		}
		let text: string;
		try {
			const bytes = await workspace.fs.readFile(uri);
			text = Buffer.from(bytes).toString('utf8');
		} catch {
			return;
		}
		const discovered = discoverStrictTests(text);
		this.methods.set(keyOf(uri), discovered);
		const known = this.results.get(keyOf(uri));
		const live = known && [...known.values()].some((item) => !item.cached);
		if (live) {
			this.refreshCoverage(uri);
			return;
		}
		const visible = visibleMethods(discovered);
		if (visible.length === 0) {
			this.removeFileIfEmpty(uri);
			this.refreshCoverage(uri);
			return;
		}
		const fileItem = this.ensureFileItem(uri);
		fileItem.children.replace([]);
		for (const method of visible) {
			this.ensureMethodItem(uri, method);
		}
		this.refreshCoverage(uri);
	}

	/** Collects what happens to files, a git pull or another branch changes hundreds at once. */
	private onDiskChange(uri: Uri, change: 'saved' | 'changed' | 'deleted' = 'changed'): void {
		if (change !== 'changed' || this.changes.get(uri.fsPath) !== 'saved') {
			this.changes.set(uri.fsPath, change);
		}
		this.applying ??= this.applyChanges().finally(() => this.applying = undefined);
	}

	/** The unsaved text of uri was saved or discarded, the editor shows the disk again. */
	private showDisk(uri: Uri): void {
		if (this.unsaved.delete(keyOf(uri))) {
			this.onDiskChange(uri, 'saved');
		}
	}

	private async applyChanges(): Promise<void> {
		while (this.changes.size > 0) {
			await new Promise((resolve) => setImmediate(resolve));
			for (let known = 0; this.changes.size > manyChanges && this.changes.size > known;) {
				known = this.changes.size;
				await new Promise((resolve) => setTimeout(resolve, manyChangesMs));
			}
			const changes = [...this.changes];
			this.changes.clear();
			await this.applyChange(changes);
		}
	}

	/** Tests changed files and those using changed or deleted ones. Unsaved text wins: its file keeps its marks and results. */
	private async applyChange(changes: Array<[string, 'saved' | 'changed' | 'deleted']>): Promise<void> {
		const deleted: string[] = [], changed: string[] = [], unsaved: string[] = [];
		const dirty = new Set(workspace.textDocuments.filter((document) => document.isDirty).map((document) => keyOf(document.uri)));
		await inSlices(changes, ([file, change]) => {
			if (isGone(file, change === 'deleted')) {
				this.changedFiles.forget(file);
				this.removeFile(Uri.file(file));
				deleted.push(file);
			} else if (this.changedFiles.isChanged(file)) {
				changed.push(file);
				if (change !== 'saved' && dirty.has(keyOf(Uri.file(file)))) {
					this.changedFiles.forget(file);
					this.unsaved.add(keyOf(Uri.file(file)));
					unsaved.push(file);
				}
			}
		});
		await this.askGitForNew(changed.map((file) => Uri.file(file)));
		const tested = changed.filter((file) => !this.isIgnored(Uri.file(file)));
		await manyAtOnce(tested.filter((file) => !unsaved.includes(file)), async (file) => {
			this.invalidate(Uri.file(file));
			await this.discoverFile(Uri.file(file));
		});
		if (tested.length + deleted.length > 0) {
			await this.tester.changed(tested, deleted, unsaved);
		}
	}

	/** A new file can be in a folder git ignores since (a worktree, new artifacts). */
	private async askGitForNew(uris: Uri[]): Promise<void> {
		const folders = new Set(uris.filter((uri) => !this.methods.has(keyOf(uri)) && !this.isIgnored(uri)).map((uri) =>
			workspace.getWorkspaceFolder(uri)));
		await Promise.all([...folders].map(async (folder) =>
			folder && this.ignored.set(folder.uri.toString(), await gitIgnored(folder.uri.fsPath))));
	}

	private invalidate(uri: Uri): void {
		this.published.delete(keyOf(uri));
		this.results.delete(keyOf(uri));
		this.values.delete(keyOf(uri));
		const fileItem = this.findFileItem(uri);
		if (fileItem) {
			fileItem.description = undefined;
			fileItem.error = undefined;
			fileItem.children.forEach((child) => {
				child.description = undefined;
				child.error = undefined;
			});
		}
	}

	/** Errors of `strict test` mark the type as errored (its tests already failed with them), lint stays in Problems. */
	public applyDiagnostics(uri: Uri, diagnostics: readonly Diagnostic[]): void {
		const errors = testErrors(diagnostics);
		const fileItem = this.findFileItem(uri) ?? (errors.length > 0 ? this.ensureFileItem(uri) : undefined);
		if (fileItem) {
			const line = errors[0]?.range.start.line ?? 0;
			fileItem.error = errors.length > 0 ? errors.map((item) => item.message).join('\n') : undefined;
			fileItem.range = new Range(line, 0, line, 0);
		}
		this.refreshCoverage(uri);
		this.queuePublish();
	}

	private removeFile(uri: Uri): void {
		this.results.delete(keyOf(uri));
		this.methods.delete(keyOf(uri));
		const packageItem = this.controller.items.get(idsOf(uri).package);
		packageItem?.children.delete(idsOf(uri).file);
		if (packageItem?.children.size === 0) {
			this.controller.items.delete(packageItem.id);
		}
	}

	private removeFileIfEmpty(uri: Uri): void {
		const fileItem = this.findFileItem(uri);
		if (!fileItem || fileItem.error) {
			return;
		}
		if (fileItem.children.size === 0) {
			this.removeFile(uri);
		}
	}

	// VS Code retains only 128 test results. Publish at most every 3 s while testing, then immediately when idle.
	private queuePublish(): void {
		if (this.publishTimer && this.busyFiles > 0) {
			return;
		}
		clearTimeout(this.publishTimer);
		this.publishTimer = setTimeout(() => afterTyping('publish', () => {
			this.publishing = this.publishing.catch(() => undefined).then(() => this.publishAll());
		}), this.busyFiles > 0 ? 3000 : 40);
	}

	/** The results of the visible files, all only once Strict is idle: each publish is a new entry in Test Results, every few
	 * seconds one for files nobody looks at made it flicker. Only the output of the visible files goes into it. */
	private async publishAll(): Promise<void> {
		this.publishTimer = undefined;
		const isFull = this.isNewResult;
		if (isFull) {
			this.isNewResult = false;
			this.published.clear();
		}
		this.updateStatus();
		await inSlices([...this.methods.keys()], (key) => this.refreshCoverage(Uri.file(key)));
		const request = new TestRunRequest(undefined, undefined, undefined, false, true);
		// One run: VS Code gives every item of a result a state per run, a run per type made each full publish cost 250 MB
		let run: TestRun | undefined;
		const printed = new Set<string>();
		const shown = new Set(window.visibleTextEditors.map((editor) => keyOf(editor.document.uri)));
		await inSlices([...this.methods.keys()].sort((left, right) => Number(shown.has(right)) - Number(shown.has(left))), (key) => {
			const fileItem = this.findFileItem(Uri.file(key));
			const fingerprint = this.fingerprint(key);
			if (!fileItem?.uri || !this.results.get(key)?.size || this.published.get(key) === fingerprint ||
				this.busyFiles > 0 && !shown.has(key)) {
				return;
			}
			this.published.set(key, fingerprint);
			run ??= this.newResult(request, isFull);
			this.publishFile(run, key, fileItem, shown.has(key) ? printed : undefined);
		});
		run?.end();
	}

	/** A full result replaces the older ones: outdated as a whole they cost nothing when a file changes, see OutdatedFiles. */
	private newResult(request: TestRunRequest, isFull: boolean): TestRun {
		if (isFull) {
			this.controller.invalidateTestResults();
		}
		this.outdated.clear();
		return this.controller.createTestRun(request, 'SCrunch', false);
	}

	private publishFile(run: TestRun, key: string, fileItem: TestItem, printed?: Set<string>): void {
		const uri = fileItem.uri!;
		this.dropUnknownMethods(uri, fileItem);
		const discovered = this.methods.get(key) ?? [];
		const grouped = groupByMethod(this.results.get(key) ?? new Map(), discovered);
		for (const method of visibleMethods(discovered)) {
			const summary = grouped.get(method.header);
			if (summary) {
				this.publishMethod(run, uri, this.ensureMethodItem(uri, method), method, summary, printed);
			}
		}
		const time = this.processTimes.get(key);
		if (time && time.processMs - time.testsMs >= 100 && printed) {
			run.appendOutput(`${fileItem.label}: strict test took ${formatDuration(time.processMs)}, its tests ${formatDuration(time.testsMs)}\r\n`);
		}
	}

	private fingerprint(key: string): string {
		return publishFingerprint(this.results.get(key)) + (this.findFileItem(Uri.file(key))?.error ?? '');
	}

	/** Publishes the result of method, its output unless printed has it (see unprintedOutput) or there is no printed. */
	private publishMethod(
		run: TestRun,
		uri: Uri,
		methodItem: TestItem,
		method: DiscoveredMethod,
		summary: MethodSummary,
		printed?: Set<string>
	): void {
		const open = summary.messages.filter((item) => item.state !== 0 && item.state !== 1);
		methodItem.description = summary.failed
			? formatErrorSummary(summary.messages.find((item) => item.state === 0)?.message)
			: open.length > 0 ? (open.some((item) => item.state === 2) ? 'too slow' : 'not judged')
				: summary.cached ? 'cached' : undefined;
		const durationMs = summary.hasDuration ? summary.duration : undefined;
		this.appendMethodOutput(run, methodItem, summary,
			printed && unprintedOutput(methodOutput(summary), keyOf(uri), printed, this.where(uri)));
		methodItem.tags = isManualMethod(method) ? [this.manualTag] : isSlow({ durationMs, cached: summary.cached },
			slowTestMilliseconds()) ? [this.slowTag] : [];
		if (summary.failed) {
			run.failed(methodItem, summary.messages.filter((item) => item.state === 0).map((item) => this.toMessage(uri, item)),
				durationMs);
			return;
		}
		if (open.length > 0) {
			run.errored(methodItem, open.map((item) => this.toMessage(uri, item)), durationMs);
			return;
		}
		run.passed(methodItem, durationMs);
	}

	/** methodLine of item before its output, none without (each output costs VS Code memory in every result), the method
	 * header shows the time with the decorations, the Testing view next to the method. */
	private appendMethodOutput(run: TestRun, item: TestItem, summary: MethodSummary, output: string | undefined): void {
		if (!output) {
			return;
		}
		const open = !summary.failed && summary.messages.some((item) => item.state !== 0 && item.state !== 1);
		const text = [methodLine(summary.failed, summary.hasDuration ? summary.duration : undefined, open), output]
			.filter(Boolean).join('\n');
		run.appendOutput(text.replace(/\n/g, '\r\n') + '\r\n', undefined, item);
	}

	/** Marks of the last results, kept while typing (the editor moves them with their lines), the next test replaces them. */
	private refreshCoverage(uri: Uri): void {
		const results = this.results.get(keyOf(uri)) ?? new Map();
		const errorLines = new Set(testErrors(languages.getDiagnostics(uri)).map((item) => item.range.start.line));
		const values = this.values.get(keyOf(uri));
		this.decorations.applyCoverage(uri.toString(), lineCoverageMarks(this.methodsFor(uri), results, errorLines,
			this.lineCounts.get(keyOf(uri)), values));
	}

	private toMessage(uri: Uri, message: TestRunnerNotification): TestMessage {
		const discrepancy = message.expected && message.actual
			? { expected: message.expected, actual: message.actual }
			: parseDiscrepancy(message.details);
		const text = discrepancy
			? `Expected: ${discrepancy.expected}\nActual: ${discrepancy.actual}`
			: (message.message || message.details || 'failed');
		const testMessage = discrepancy
			? TestMessage.diff(text, discrepancy.expected, discrepancy.actual)
			: new TestMessage(text);
		testMessage.location = new Location(uri, new Position(message.lineNumber, 0));
		const stackText = message.stackTrace || message.message;
		const frames = parseStackFrames(stackText);
		if (frames.length > 0) {
			testMessage.stackTrace = frames.map((frame) =>
				new TestMessageStackFrame(
					frame.label,
					this.fileUri(frame.file, uri),
					new Position(Math.max(0, frame.line - 1), 0)
				)
			);
		}
		return testMessage;
	}

	private ensureMethodItem(uri: Uri, method: DiscoveredMethod): TestItem {
		const fileItem = this.ensureFileItem(uri);
		const isOverloaded = this.methodsFor(uri).filter((other) => other.name === method.name).length > 1;
		const methodItem = this.ensureChild(fileItem, idsOf(uri, method.header).method, isOverloaded ? method.header : method.name, uri);
		methodItem.range = new Range(method.lineNumber, 0, method.lineNumber, 0);
		methodItem.tags = isManualMethod(method) ? [this.manualTag] : [];
		methodItem.children.replace([]);
		return methodItem;
	}

	private ensureFileItem(uri: Uri): TestItem {
		const ids = idsOf(uri);
		let packageItem = this.controller.items.get(ids.package);
		if (!packageItem) {
			const folder = path.dirname(workspace.asRelativePath(uri, false));
			packageItem = this.controller.createTestItem(ids.package, folder === '.'
				? workspace.getWorkspaceFolder(uri)?.name ?? folder : folder);
			this.controller.items.add(packageItem);
		}
		const fileItem = this.ensureChild(packageItem, ids.file, typeNameFromPath(uri.fsPath), uri);
		fileItem.sortText = fileItem.label;
		fileItem.range = new Range(0, 0, 0, 0);
		return fileItem;
	}

	private findFileItem(uri: Uri): TestItem | undefined {
		const ids = idsOf(uri);
		return this.controller.items.get(ids.package)?.children.get(ids.file);
	}

	private dropUnknownMethods(uri: Uri, fileItem: TestItem): void {
		const visible = new Set(visibleMethods(this.methodsFor(uri)).map((method) => method.header));
		const stale: string[] = [];
		fileItem.children.forEach((child) => {
			if (!visible.has(methodKeyFromItem(child))) {
				stale.push(child.id);
			}
		});
		for (const id of stale) {
			fileItem.children.delete(id);
		}
	}

	private async revealTest(uri: Uri, lineNumber: number): Promise<void> {
		const item = this.itemAt(uri, lineNumber);
		if (item) {
			await commands.executeCommand('vscode.revealTestInExplorer', item);
		}
		await commands.executeCommand('workbench.view.testing.focus');
		await commands.executeCommand('workbench.panel.testResults.view.focus');
	}

	/** Tests the files of the requested items in one run, Strict answers from its caches for unchanged ones, with line counts
	 * for the Coverage profile, the Stop button kills Strict. */
	private async onRunRequest(request: TestRunRequest, token: CancellationToken): Promise<void> {
		const items = itemsIn(request, this.controller);
		const run = this.controller.createTestRun(request, 'SCrunch', true);
		this.outdated.clear();
		const abort = new AbortController();
		const cancelled = token.onCancellationRequested(() => abort.abort());
		this.userRunDepth += 1;
		try {
			const tested = items.filter((item) => {
				const method = this.methodOfItem(item);
				return method && method.tests.length > 0 && !isManualMethod(method);
			});
			tested.forEach((item) => run.started(item));
			const files = [...new Set(tested.map((item) => item.uri!.fsPath))];
			const isCoverage = request.profile?.kind === TestRunProfileKind.Coverage;
			await this.tester.retest(files, abort.signal, isCoverage);
			for (const item of items) {
				if (token.isCancellationRequested) {
					run.skipped(item);
				} else {
					await this.runOne(run, request, item, abort.signal);
				}
			}
			if (isCoverage && !token.isCancellationRequested) {
				files.forEach((file) => this.addCoverage(run, Uri.file(file)));
			}
			files.forEach((file) => this.published.set(keyOf(Uri.file(file)), this.fingerprint(keyOf(Uri.file(file)))));
		} finally {
			cancelled.dispose();
			this.userRunDepth -= 1;
			run.end();
			this.queuePublish();
		}
		const first = items.find((item) => item.uri);
		if (first?.uri) {
			await this.revealTest(first.uri, first.range?.start.line ?? 0);
		}
	}

	/** Implementation lines of uri with how often its last coverage run executed them, test lines are timed tests already. */
	private addCoverage(run: TestRun, uri: Uri): void {
		const tests = new Set(this.methodsFor(uri).flatMap((method) => method.tests.map((test) => test.lineNumber)));
		const details = [...this.lineCounts.get(keyOf(uri))?.values() ?? []].filter((count) => !tests.has(count.line)).map((count) =>
			new StatementCoverage(count.executions, new Position(count.line, 0)));
		if (details.length > 0) {
			const coverage = FileCoverage.fromDetails(uri, details);
			this.coverageDetails.set(coverage, details);
			run.addCoverage(coverage);
		}
	}

	private async runOne(run: TestRun, request: TestRunRequest, item: TestItem, signal: AbortSignal): Promise<void> {
		const uri = item.uri;
		if (!uri) {
			run.skipped(item);
			return;
		}
		const method = this.methodOfItem(item);
		if (!method) {
			run.skipped(item);
			return;
		}
		if (method.tests.length > 0 && !isManualMethod(method)) {
			this.reportItem(run, uri, item, method);
			return;
		}
		const included = request.include?.length === 1 ? request.include[0] : undefined;
		const explicit = included !== undefined && included.uri?.fsPath === uri.fsPath &&
			(included.id === item.id || !this.methodOfItem(included));
		if (!shouldExecuteManual(method, explicit)) {
			run.skipped(item);
			return;
		}
		const blocking = blockingErrors(uri);
		if (blocking.length > 0) {
			const text = blocking.map((item) => item.message).join('\n');
			run.appendOutput(text.replace(/\n/g, '\r\n') + '\r\n',
				new Location(uri, new Position(0, 0)), item);
			run.failed(item, new TestMessage('Fix errors before running.\n' + text));
			return;
		}
		run.started(item);
		try {
			await this.tester.run(uri, method.name, signal);
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			run.failed(item, new TestMessage(text));
			return;
		}
		const result = await this.waitForResult(uri, method);
		if (!result) {
			run.failed(item, new TestMessage('Strict did not return a result for ' + method.name));
			return;
		}
		this.reportStored(run, uri, item, method, result);
	}

	private async waitForResult(uri: Uri, method: DiscoveredMethod): Promise<TestRunnerNotification | undefined> {
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline) {
			const found = this.resultFor(uri, method);
			if (found && !found.cached) {
				return found;
			}
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return this.resultFor(uri, method);
	}

	private resultFor(uri: Uri, method: DiscoveredMethod): TestRunnerNotification | undefined {
		const byLine = this.results.get(keyOf(uri));
		if (!byLine) {
			return undefined;
		}
		const atMethod = byLine.get(method.lineNumber);
		if (atMethod) {
			return atMethod;
		}
		return [...byLine.values()].find((item) => item.methodName === method.name);
	}

	private reportItem(run: TestRun, uri: Uri, item: TestItem, method: DiscoveredMethod): void {
		const byLine = this.results.get(keyOf(uri)) ?? new Map();
		const messages = method.tests.length > 0
			? method.tests.map((test) => byLine.get(test.lineNumber)).filter(Boolean) as TestRunnerNotification[]
			: [byLine.get(method.lineNumber)].filter(Boolean) as TestRunnerNotification[];
		if (messages.length === 0) {
			run.skipped(item);
			return;
		}
		this.reportStored(run, uri, item, method, messages[0], messages);
	}

	private reportStored(
		run: TestRun,
		uri: Uri,
		item: TestItem,
		method: DiscoveredMethod,
		primary: TestRunnerNotification,
		all = [primary]
	): void {
		const summary: MethodSummary = {
			duration: all.reduce((total, message) => total + (message.durationMs ?? 0), 0),
			hasDuration: all.some((message) => message.durationMs !== undefined),
			failed: all.some((message) => message.state === 0),
			cached: all.every((message) => Boolean(message.cached)),
			messages: all
		};
		const unsettled = all.filter((message) => message.state !== 0 && message.state !== 1);
		item.description = summary.failed
			? formatErrorSummary(primary.message)
			: unsettled.length > 0 ? (unsettled.some((message) => message.state === 2) ? 'too slow' : 'not judged')
				: undefined;
		this.appendMethodOutput(run, item, summary, formatMethodOutput(methodOutput(summary), this.where(uri)));
		const durationMs = summary.hasDuration ? summary.duration : undefined;
		if (summary.failed) {
			const failed = all.filter((message) => message.state === 0);
			run.failed(item, failed.map((message) => this.toMessage(uri, message)), durationMs);
			return;
		}
		if (unsettled.length > 0) {
			run.errored(item, unsettled.map((message) => this.toMessage(uri, message)), durationMs);
			return;
		}
		run.passed(item, durationMs);
	}

	private itemAt(uri: Uri, lineNumber: number): TestItem | undefined {
		const fileItem = this.findFileItem(uri);
		if (!fileItem) {
			return undefined;
		}
		let match: TestItem | undefined;
		fileItem.children.forEach((child) => {
			const method = this.methodOfItem(child);
			if (method && lineBelongsTo(method, lineNumber)) {
				match = child;
			}
		});
		return match ?? fileItem;
	}

	private methodOfItem(item: TestItem): DiscoveredMethod | undefined {
		return item.uri && this.methodsFor(item.uri).find((method) => method.header === methodKeyFromItem(item));
	}

	private methodsFor(uri: Uri): DiscoveredMethod[] {
		return this.methods.get(keyOf(uri)) ?? [];
	}

	private ensureChild(parent: TestItem, id: string, label: string, uri: Uri): TestItem {
		let item = parent.children.get(id);
		if (!item) {
			item = this.controller.createTestItem(id, label, uri);
			parent.children.add(item);
		} else {
			item.label = label;
		}
		return item;
	}

	private parseUri(value: string | undefined): Uri | undefined {
		if (!value) {
			return undefined;
		}
		try {
			return Uri.parse(value);
		} catch {
			return undefined;
		}
	}

	/** Stack frame files printed by Strict as full paths, the test output links them. */
	private where(uri: Uri): (file: string) => string {
		return (file) => this.fileUri(file, uri).fsPath;
	}

	private fileUri(filePath: string, uri: Uri): Uri {
		return Uri.file(this.tester.frameFile(filePath, uri.fsPath));
	}

	private isIgnored(uri: Uri): boolean {
		const normalized = uri.fsPath.replace(/\\/g, '/');
		const folder = workspace.getWorkspaceFolder(uri);
		return /\/(bin|obj|node_modules|\.git)\//i.test(`/${normalized}/`) ||
			isIgnoredBy(uri.fsPath, (folder && this.ignored.get(folder.uri.toString())) ?? new Set());
	}
}

/** Whether file is not there, or only with other capitals after it was renamed to them. */
function isGone(file: string, wasDeleted: boolean): boolean {
	try {
		return !fs.existsSync(file) || wasDeleted && path.basename(fs.realpathSync.native(file)) !== path.basename(file);
	} catch {
		return true;
	}
}

export function registerScrunch(decorations: DecorationController, tester: ScrunchTester, memento: Memento): ScrunchController {
	return new ScrunchController(decorations, tester, memento);
}

function keyOf(uri: Uri): string {
	return normalizeFsPath(uri.fsPath);
}

/** The ids of the package (the folder of uri), type and method holding header in the Testing view. */
function idsOf(uri: Uri, header = ''): ReturnType<typeof testIds> {
	return testIds(keyOf(uri), header);
}

/** The header of a method item, it tells overloads apart. */
function methodKeyFromItem(item: TestItem): string {
	return item.id.startsWith('#') ? item.id.slice(1) : item.label;
}

function methodOutput(summary: MethodSummary): MethodOutput {
	const failed = summary.messages.find((item) => item.state === 0);
	const consoleOutput = uniqueText(summary.messages.map((item) => item.consoleOutput));
	const discrepancy = failed
		? (failed.expected && failed.actual
			? { expected: failed.expected, actual: failed.actual }
			: parseDiscrepancy(failed.details))
		: undefined;
	return {
		consoleOutput,
		details: failed?.details,
		expected: discrepancy?.expected,
		actual: discrepancy?.actual,
		stackTrace: failed?.stackTrace,
		message: failed?.message,
		failed: summary.failed
	};
}

function uniqueText(values: Array<string | undefined>): string | undefined {
	const parts = [...new Set(values.map((value) => value?.trim()).filter(Boolean))] as string[];
	return parts.length > 0 ? parts.join('\n') : undefined;
}

function testErrors(diagnostics: readonly Diagnostic[]): Diagnostic[] {
	return diagnostics.filter((item) => item.source === testErrorSource);
}

/** Errors of `strict test` in the folder of uri, a Run method is not started while there are any. */
function blockingErrors(uri: Uri): Diagnostic[] {
	const folder = normalizeFsPath(uri.fsPath).replace(/\/[^/]+$/, '');
	return [...new Map([uri, ...workspace.textDocuments.map((document) => document.uri).filter((other) =>
		normalizeFsPath(other.fsPath).replace(/\/[^/]+$/, '') === folder)].map((other) => [keyOf(other), other])).values()]
		.flatMap((other) => testErrors(languages.getDiagnostics(other)));
}

function publishFingerprint(byLine = new Map<number, TestRunnerNotification>()): string {
	return [...byLine].map(([line, message]) => [line, message.state, message.cached ? 1 : 0, message.durationMs ?? '',
		message.details ?? '', message.consoleOutput ?? '', message.expected ?? '', message.actual ?? ''].join(':')).sort().join('|');
}

function itemsIn(request: TestRunRequest, controller: TestController): TestItem[] {
	if (request.include && request.include.length > 0) {
		return expandItems(request.include, request.exclude ?? []);
	}
	const roots: TestItem[] = [];
	controller.items.forEach((item) => roots.push(item));
	return expandItems(roots, request.exclude ?? []);
}

function expandItems(items: readonly TestItem[], exclude: readonly TestItem[]): TestItem[] {
	const skip = new Set(exclude);
	const result: TestItem[] = [];
	const visit = (item: TestItem) => {
		if (skip.has(item)) {
			return;
		}
		if (item.children.size === 0) {
			result.push(item);
			return;
		}
		item.children.forEach(visit);
	};
	for (const item of items) {
		visit(item);
	}
	return result;
}

function testPick(test: TestRunnerNotification): QuickPickItem & { test: TestRunnerNotification } {
	const duration = `${formatDuration(test.durationMs) ?? ''}${test.cached ? ' cached' : ''}`.trim() || undefined;
	return {
		label: test.expression || `line ${test.lineNumber + 1}`,
		description: test.state === 0 ? 'failed' : test.state === 1 ? 'passed' : test.state === 2 ? 'too slow' : 'not judged',
		detail: duration,
		test
	};
}
