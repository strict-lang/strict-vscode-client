import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { compilerFile, normalizeFsPath } from './paths';
import { discoverStrictTests, isSlowHeader, typeNameFromPath } from './scrunchDiscover';
import { inSlices } from './slices';
import { rememberClient } from './strictServers';
import { TestRunnerNotification } from './testResults';

export type StrictRun = { exitCode: number; output: string; durationMs: number };
export type RunOptions = { signal?: AbortSignal; timeoutMs?: number; cwd?: string; input?: string; env?: Record<string, string>;
	priority?: number };
export type CheckIssue = { file: string; line: number; rule: string; target: string; isHint?: boolean };
export type LineCount = { file: string; line: number; executions: number; ms: number; selfMs: number };
/** How often a line ran in `strict test <file> <root> values` with what it calculated when that was the same on every hit
 * (`sum = 5 + 3 = 8` is name sum, value `5 + 3 = 8`), else each, its values per hit (`false, true, ...`). */
export type LineValue = { file: string; line: number; hits: number; name?: string; value?: string; each?: string };

const defaultTimeoutMs = 60000;
const upToDateLine = /^Tests up to date: /m;
/** Ends a test run. A pass may add `, 13 tests` and `, stored`. A file with a too-slow test ends
 * `N tests failed, S too slow, U not judged in File`. `Tests up to date:` means native tests passed and nothing changed. */
const summaryLine = /^(?:All tests passed in |\d+ (?:tests )?failed(?:, \d+ too slow, \d+ not judged)? in |Tests up to date: |No unit tests in |\d+ internal tests? not run in )/m;
/** `No unit tests in File, 2 tests of slow methods skipped` or `3 internal tests not run in File, ...`: no test ran or passed. */
const withoutTestsLine = /^(?:No unit tests in |\d+ internal tests? not run in )/m;
/** Self-build notices printed by Strict about the compiler executable, not about the file. */
const outdatedLine = /strict(?:\.exe)? (?:is older than (?:the (?:pulled )?)?Strict sources, |is rebuilt by another strict right now, |could not be rebuilt \(exit code \d+\), |can not build the pulled sources \(exit code \d+\), |is up to date, )/;
const builtLine = /^(?:Built \S+(?: for Linux)?(?:, unchanged)?|Building \S+: .*|Up to date: \S+ \(last changed .*)$/;
/** Step timing lines (`05.9s: MLIR emission`, `  [build] ...: 0.1234 s`) and total/stage summaries (`Total: 01.0s, A.exe built`). */
const phaseLine = /^(?:\d+(?:\.\d+)?s: |  \[build\] .+: \d+(?:\.\d+)? s$|(?:Total|Stage \S+|Seed stage|Final stage): \d+(?:\.\d+)?s, .+ built$)/;
const lineCount = /^Line (.+?\.strict):(\d+) executed (\d+) times in (\d+(?:\.\d+)?) ms \(self (-?\d+(?:\.\d+)?) ms\)$/;
const valueLine = /^Value (.+?\.strict):line (\d+) hit (\d+) times(?:(, each: (.*))|: (.+?) = (.*))?$/;
const testLine = /^Test (passed|failed|too slow): (.*) in (\S+?)(?: at .+?:line (\d+))?(?: took \d+ ms on the VM, .*)?(?: \(stopped, .*)?$/;
/** `Test failed: Score(4).Points is 9 in Points at Engine/Score.strict:line 3 (0.1 ms)` */
const failedTestLine = /^Test failed: (.*) in \S+ at (.+?\.strict):line (\d+)/;
const untestedLine = 'Not tested yet: ';
const notJudgedLine = /^Tests not judged: /;
const stackLine = /^\s+(at .+ in .+:line \d+|\.\.\. \(skipped \d+ lines\))$/;
const issuePattern = /^(.+?\.strict):line (\d+): (\w+): (.*)$/;
/** `Rule: detail in File.strict:line N` or `File.strict:N`, and `File.strict:line N: Rule: detail` (SourceIsEmpty and the check rules). */
const errorInFile = /^\w+: .* in (.+?\.strict):(?:line )?(\d+)/m;
const errorInFileOnly = /^\w+: .* in (.+?\.strict)(?:,|\s|$)/m;
const errorAtLine = /^(.+?\.strict):line (\d+): (\w+): /m;
const timedOutLine = /^Timed out after \S+ s$/m;
const overBudget = 'TestDurationMustNotExceedHundredMilliseconds';
export const testDuration = / \((\d+(?:\.\d+)?) ms\)$/;

const gigabyte = 2 ** 30;
/** Memory a `strict test` takes with the server it may start. */
const testMemory = 0.2 * gigabyte;
/** A server for many users (100 GB and more) keeps this much memory free. */
const keptMemory = 20 * gigabyte;

/** How many `strict test` processes run at once: configured, 0 is half the cores (a running game keeps the other half), fewer
 * when memory is short: a quarter of what is free is for tests, a server keeps 20 GB free. 0 when not even one has room. */
export function testProcesses(configured: number, cores: number, memory: { free: number; total: number }): number {
	const usable = memory.total >= 100 * gigabyte ? memory.free - keptMemory : memory.free / 4;
	return Math.max(0, Math.min(configured > 0 ? configured : Math.max(1, Math.floor(cores / 2)), Math.floor(usable / testMemory)));
}

/** Memory of this computer for testProcesses. */
export function memoryNow(): { free: number; total: number } {
	return { free: os.freemem(), total: os.totalmem() };
}

/** For strict commands that answer only for themselves: else each one repeats the red tests of the last build of its folder first,
 * also those of a file that is green by now, and a build does not wait for its tests. */
export const withoutLastTests = { STRICT_LATER: '0' };

/** Tests of one file in the new VM share its image: two at the same time (typed text, suggestions, a terminal) run each other's
 * text and are red or green for it. The older VM keeps them apart, a STRICT_RUN of the user stays. */
const testVm = () => ({ STRICT_RUN: process.env.STRICT_RUN || 'vm' });

/** Runs root/strict in options.cwd, the project folder of the file it gets (see projectFolder), else in root. */
export function runStrict(root: string, args: string[], options: RunOptions = {}): Promise<StrictRun> {
	return runProcess(path.join(root, compilerFile), args, options.cwd ?? root, { ...options, env: { ...withoutLastTests, ...testVm(), ...options.env } });
}

const helps = new Map<string, Promise<string>>();

/** Whether the strict in root has command, a line of `strict help` starts with it. Asked once for each strict. */
export async function hasCommand(root: string, command: string): Promise<boolean> {
	const compiler = path.join(root, compilerFile);
	const key = `${compiler}:${fs.statSync(compiler, { throwIfNoEntry: false })?.mtimeMs}`;
	let help = helps.get(key);
	if (!help) {
		helps.clear();
		help = runStrict(root, ['help']).then((run) => {
			if (run.exitCode !== 0) { helps.delete(key); }
			return run.exitCode === 0 ? run.output : '';
		});
		helps.set(key, help);
	}
	return (await help).split(/\r?\n/).some((line) => line === command || line.startsWith(`${command} `));
}

/** Whether `strict build` builds first and leaves its tests to the background, an older strict takes --last for a method name. */
export function hasLastTests(root: string): Promise<boolean> {
	return hasCommand(root, 'strict test --last');
}

/** Waits for the tests the last build in project left to the background, exit code 0 when none is red. */
export async function runLastTests(root: string, project: string, signal: AbortSignal): Promise<StrictRun> {
	const run = () => runStrict(root, ['test', '--last'], { cwd: project, signal, timeoutMs: 0, env: { STRICT_LATER: '' } });
	const first = await run();
	// It starts with what was red before these tests, only the next answer is without files that became green.
	return first.exitCode === 0 || signal.aborted ? first : run();
}

/** Red tests and errors `strict test --last` printed in project with their zero based lines, and the files it did not test yet. */
export function lastFailures(output: string, project: string):
	{ failures: Array<{ file: string; line: number; message: string }>; untested: string[] } {
	const lines = output.split(/\r?\n/);
	return {
		failures: lines.flatMap((line, index) => {
			const test = failedTestLine.exec(line);
			if (test) {
				const actual = /^ {2}got: (.*)$/.exec(lines[index + 1] ?? '')?.[1];
				return [{ file: path.resolve(project, test[2]), line: Number(test[3]) - 1,
					message: test[1] + (actual === undefined ? '' : `, got ${actual}`) }];
			}
			const location = line.startsWith('Test ') ? undefined : crashLocation(line, project);
			return location ? [{ ...location, message: withoutLocation(line) }] : [];
		}),
		untested: lines.filter((line) => line.startsWith(untestedLine)).map((line) => path.resolve(project, line.slice(untestedLine.length)))
	};
}

/** Traces the values of file for up to 20 s without a strict server: it is as fast, stopping it really stops it, and strict
 * starts tracing in a process that is gone afterwards, so stopOwnServers would not know its server. */
export function runValues(root: string, file: string, rootArgument: string, cwd: string, signal?: AbortSignal): Promise<StrictRun> {
	return runStrict(root, ['test', file, rootArgument, 'values', 'unit'], { cwd, signal, timeoutMs: 20000, env: { STRICT_SERVER: '0' } });
}

/** Checks folder at the lowest priority, that of the programs it starts too: a large folder takes half a minute on many cores.
 * Without a strict server, which would keep its own priority and go on after the check is stopped. */
export function runCheck(root: string, folder: string, cwd: string, signal: AbortSignal): Promise<StrictRun> {
	return runStrict(root, ['check', folder], { cwd, signal, env: { STRICT_SERVER: '0' }, priority: os.constants.priority.PRIORITY_LOW,
		timeoutMs: 600000 });
}

/** Zero based line of before in after, undefined when it was edited itself: edits are between the first and last changed line. */
export function movedLine(before: string, after: string, line: number): number | undefined {
	const [old, current] = [before, after].map((text) => text.split(/\r?\n/));
	let same = 0;
	while (same < old.length && old[same] === current[same]) {
		same++;
	}
	let end = 0;
	while (end < Math.min(old.length, current.length) - same && old[old.length - 1 - end] === current[current.length - 1 - end]) {
		end++;
	}
	return line < same ? line : line >= old.length - end ? line + current.length - old.length : undefined;
}

const ignoring = new Map<string, Promise<Set<string>>>();

/** Untracked files and folders git ignores in folder, normalized for isIgnoredBy, else in the repositories directly in it, never
 * folder itself (opened on purpose), calls while one runs for folder share it. */
export function gitIgnored(folder: string): Promise<Set<string>> {
	const running = ignoring.get(folder) ?? listIgnored(folder).finally(() => ignoring.delete(folder));
	ignoring.set(folder, running);
	return running;
}

/** The folders of repository with tracked .strict files where Strict finds types for a project beside it. */
export async function trackedFolders(repository: string): Promise<string[]> {
	const run = await runProcess('git', ['ls-files', '-z', '--', '*.strict'], repository);
	const names = run.exitCode === 0 ? run.output.split('\0').filter(Boolean) : [];
	return [...new Set(names.map((name) => path.posix.dirname(name)))].filter((folder) => folder === '.' ||
		folder.split('/').every((part) => /^[A-Z]/.test(part) && part !== 'Release' && part !== 'Tools'));
}

async function listIgnored(folder: string): Promise<Set<string>> {
	const run = await runProcess('git', ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], folder);
	if (run.exitCode !== 0) {
		const repositories = (await fs.promises.readdir(folder).catch(() => [])).filter((name) =>
			fs.existsSync(path.join(folder, name, '.git')));
		const sets = await Promise.all(repositories.map((name) => gitIgnored(path.join(folder, name))));
		return new Set(sets.flatMap((set) => [...set]));
	}
	return new Set(run.output.split('\0').filter((entry) => entry && entry !== './').map((entry) =>
		normalizeFsPath(path.resolve(folder, entry))));
}

/** Runs file in cwd with options.input as its standard input, killed with the processes it started when signal aborts or
 * after the timeout. */
export function runProcess(file: string, args: string[], cwd: string, options: RunOptions = {}): Promise<StrictRun> {
	const started = performance.now();
	return new Promise((resolve) => {
		const child = startProcess(file, args, cwd, options.env, options.priority);
		let stdout = '';
		let stderr = '';
		let failure = '';
		const stop = (reason: string) => {
			failure = reason;
			stopProcess(child);
		};
		const timeout = options.timeoutMs ?? defaultTimeoutMs;
		const timer = timeout > 0 ? setTimeout(() => stop(`Timed out after ${timeout / 1000} s`), timeout) : undefined;
		const aborted = () => stop('Stopped');
		options.signal?.addEventListener('abort', aborted, { once: true });
		if (options.signal?.aborted) {
			aborted();
		}
		child.stdout?.setEncoding('utf8').on('data', (text: string) => stdout += text);
		child.stderr?.setEncoding('utf8').on('data', (text: string) => stderr += text);
		child.on('error', (error) => failure = error.message);
		if (options.input !== undefined) {
			child.stdin?.end(options.input);
		}
		child.on('close', (code) => {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', aborted);
			resolve({ exitCode: failure || code === null ? -1 : code, output: stdout + stderr + failure,
				durationMs: performance.now() - started });
		});
	});
}

const running = new Set<ChildProcess>();

/** Stops everything startProcess started that still runs, for closing VS Code. */
export function stopProcesses(): void {
	running.forEach(stopProcess);
}

/** file started in cwd below normal priority (many tests at once must not slow VS Code) as the leader of the processes it
 * starts (elsewhere than Windows), for stopProcess. */
export function startProcess(file: string, args: string[], cwd: string, env?: Record<string, string>,
	priority = os.constants.priority.PRIORITY_BELOW_NORMAL): ChildProcess {
	const started = Date.now();
	const child = spawn(file, args, { cwd, env: { ...process.env, ...env }, windowsHide: true, detached: process.platform !== 'win32' });
	try {
		if (child.pid !== undefined) {
			running.add(child);
			const ended = path.basename(file) === compilerFile ? rememberClient(child.pid, file, started) : undefined;
			child.on('exit', () => {
				running.delete(child);
				ended?.();
			});
			os.setPriority(child.pid, priority);
		}
	} catch {
		// it already ended, the close event reports that
	}
	return child;
}

/** Kills child started by startProcess unless it ended, with the processes it started: killing only child leaves them running. */
export function stopProcess(child: ChildProcess): void {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	if (process.platform === 'win32') {
		spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }).on('error', () => child.kill());
	} else {
		process.kill(-child.pid);
	}
}

/** Ends the process id and all it started, resolves once that is done or it was gone already. */
export function stopTree(id: number): Promise<void> {
	return new Promise((resolve) => {
		if (process.platform === 'win32') {
			spawn('taskkill', ['/pid', String(id), '/t', '/f'], { windowsHide: true }).on('error', () => resolve()).on('close', () => resolve());
			return;
		}
		try {
			process.kill(-id);
		} catch {
			// it ended or leads no group, the terminal ends it
		}
		resolve();
	});
}

/** Why `strict test` printed no summary: the error it reports with its location or its timeout, else what it printed and its
 * exit code. Nothing crashed when it stopped at a test over its time budget, that test failed. */
export function crashText(run: StrictRun): string | undefined {
	const printed = printedText(run.output);
	return summaryLine.test(run.output) || isStoppedByBudget(run.output) ? undefined
		: errorInFile.test(printed) || errorAtLine.test(printed) || timedOutLine.test(printed) ? printed
			: `${printed ? printed + '\n' : ''}Strict crashed with exit code ${run.exitCode}`;
}

/** Strict ends a run without its summary when a unit test runs over its time budget, the tests after it did not run. */
function isStoppedByBudget(output: string): boolean {
	const lines = output.split(/\r?\n/);
	const last = lines.length - 1 - [...lines].reverse().findIndex((line) => testLine.test(line.replace(testDuration, '')));
	return !summaryLine.test(output) && last < lines.length && lines[last].startsWith('Test failed: ') &&
		(lines[last + 1] ?? '').startsWith(`  got: ${overBudget}`);
}

/** What Strict printed besides test results with their stacks, its summary, builds, step timings and line counts. */
function printedText(output: string): string {
	return output.split(/\r?\n/).map((line) => line.replace(testDuration, '')).filter((line) => line.trim() &&
		!testLine.test(line) && !line.startsWith('  got: ') && !stackLine.test(line) && !summaryLine.test(line) &&
		!notJudgedLine.test(line) && !outdatedLine.test(line) && !builtLine.test(line) && !phaseLine.test(line) &&
		!lineCount.test(line)).join('\n');
}

/** File and zero based line of the error Strict reports, like `ParsingFailed: ... in Examples/Bad.strict:5`,
 * `ResultMustBeUsed: ... in Queue.strict:line 66`, `Empty.strict:line 1: SourceIsEmpty: ...`, or file-level
 * `UnresolvedLink: ... in File.strict, ...`, relative to root. */
export function crashLocation(output: string, root: string): { file: string; line: number } | undefined {
	const match = errorInFile.exec(output) ?? errorAtLine.exec(output);
	if (match) {
		return { file: path.resolve(root, match[1]), line: Number(match[2]) - 1 };
	}
	const fileOnly = errorInFileOnly.exec(output);
	return fileOnly ? { file: path.resolve(root, fileOnly[1]), line: 0 } : undefined;
}

/** crash as an error shown on its own line of the editor, without the `./Examples/Bad.strict:line 4: ` it starts with. */
export function withoutLocation(crash: string): string {
	return crash.replace(errorAtLine, '$3: ');
}

/** The rule of the error Strict reports, `NameNotFound` in `./Examples/Bad.strict:line 4: NameNotFound: frst`. */
export function errorRule(text: string): string | undefined {
	return errorAtLine.exec(text)?.[3] ?? /^(?:Error: )?(\w+): /.exec(text)?.[1];
}

/** A problem shown as the next one to fix: an error stopping all tests of a file, a failed test or a `strict check` issue. */
export type Problem = { file: string; line: number; message: string; kind: 'crash' | 'test' | 'check' };
const problemOrder: Problem['kind'][] = ['crash', 'test', 'check'];

/** The problem to fix next outside focus, the file in front of the user: errors stopping tests first, then failed tests, then
 * check issues, each by file and line. */
export function nextProblem(problems: Problem[], focus: string | undefined): Problem | undefined {
	return problems.filter((problem) => !focus || normalizeFsPath(problem.file) !== normalizeFsPath(focus)).sort((first, second) =>
		problemOrder.indexOf(first.kind) - problemOrder.indexOf(second.kind) || first.file.localeCompare(second.file) ||
		first.line - second.line)[0];
}

/** Entries of queue (files to test, folders to check) in the order they may start: focus, the file in front of the user, alone
 * while it is tested, then the check of its folder, the others beside it unless focus is red (it has problems). */
export function focusedQueue(queue: string[], focus: string | undefined, state: 'testing' | 'red' | 'green'): string[] {
	if (!focus) {
		return queue;
	}
	const own = [focus, path.dirname(focus)].map((entry) => queue.filter((other) => other.length === entry.length &&
		normalizeFsPath(other) === normalizeFsPath(entry)));
	const first = own.flat();
	return state === 'testing' ? own[0] : state === 'red' ? first : [...first, ...queue.filter((entry) => !first.includes(entry))];
}

/** One result per test line Strict printed (a slow test printed as passed and then as failed for taking too long failed).
 * `Test too slow` is neither passed nor failed. Tests after one that stopped are not judged, so they are not passed. Every
 * discovered test when it only printed a cached pass or crashed, slow and native ones only when native tests are up to date. */
export function testResults(source: string, uri: string, run: StrictRun): TestRunnerNotification[] {
	const raw = run.output.split(/\r?\n/);
	const lines = raw.map((line) => line.replace(testDuration, ''));
	const crash = crashText(run);
	const timedOut = timedOutLine.exec(run.output)?.[0];
	const isStopped = isStoppedByBudget(run.output);
	const consoleOutput = crash === undefined && printedText(run.output) || undefined;
	const printed = raw.flatMap((line, index) => {
		const match = testLine.exec(lines[index]);
		const duration = testDuration.exec(line)?.[1];
		const actual = match?.[1] === 'failed' ? /^ {2}got: (.*)$/.exec(lines[index + 1] ?? '')?.[1] : undefined;
		const stack = actual === undefined ? [] : lines.slice(index + 2);
		const stackEnd = stack.findIndex((next) => !stackLine.test(next));
		return match ? [{ index, failed: match[1] === 'failed', tooSlow: match[1] === 'too slow',
			stopped: line.includes('(stopped,'), text: line, expression: match[2], method: match[3],
			line: match[4] ? Number(match[4]) - 1 : undefined, durationMs: duration === undefined ? undefined : Number(duration),
			actual, stackTrace: stack.slice(0, stackEnd < 0 ? undefined : stackEnd).map((next) => next.trim()).join('\n') || undefined }]
			: [];
	});
	const isCached = crash === undefined && printed.length === 0 && !withoutTestsLine.test(run.output);
	const last = printed[printed.length - 1];
	const result = (expression: string, lineNumber: number, methodName: string, found?: typeof printed[number]):
		TestRunnerNotification => {
		const crashed = !found && crash !== undefined;
		const comparison = expression.lastIndexOf(' is ');
		const isOverBudget = found?.actual?.includes(overBudget);
		const expected = found?.actual === undefined || isOverBudget || found?.tooSlow ? undefined : comparison < 0 ? 'true'
			: expression.slice(comparison + 4);
		const state = crashed || found?.failed ? 0 : found?.tooSlow ? 2 : 1;
		return {
			lineNumber, state, uri, methodName, expression, expected, actual: found?.tooSlow ? undefined : found?.actual,
			consoleOutput, cached: isCached || undefined, durationMs: found?.durationMs, stackTrace: found?.stackTrace,
			message: crashed ? crash : found?.tooSlow ? found.text : !found?.failed ? undefined
				: found.actual === undefined ? lines[found.index]
					: isOverBudget ? `${found.actual}${isStopped && found === last ? ', the tests after it did not run' : ''}`
						: `Expected ${expected}, got ${found.actual}`
		};
	};
	const reported = new Set<typeof printed[number]>();
	const methods = discoverStrictTests(source).filter((method) => !isSlowHeader(method.header) ||
		upToDateLine.test(run.output) || printed.some((test) => test.method === method.name));
	const stoppedLine = printed.find((test) => test.stopped)?.line;
	const unjudgedCount = Number(/^\d+ tests failed, \d+ too slow, (\d+) not judged in /m.exec(run.output)?.[1] ?? 0);
	const leavesTests = printed.some((test) => test.stopped) || unjudgedCount > 0;
	let isTimeoutReported = false;
	const discovered = methods.flatMap((method) => method.tests.flatMap((test) => {
		const all = printed.filter((candidate) => candidate.line !== undefined ? candidate.line === test.lineNumber
			: candidate.expression === test.expression && candidate.method === method.name);
		const found = all.find((candidate) => candidate.failed) ?? all.find((candidate) => candidate.tooSlow) ?? all[0];
		if (found) {
			all.forEach((candidate) => reported.add(candidate));
			found.durationMs ??= all[0].durationMs;
			return [result(test.expression, test.lineNumber, method.name, found)];
		}
		if (timedOut && !isTimeoutReported) {
			isTimeoutReported = true;
			return [{ ...result(test.expression, test.lineNumber, method.name), state: 0,
				message: `${timedOut} in ${test.expression} (line ${test.lineNumber + 1}), later tests did not run` }];
		}
		if (!isTimeoutReported && leavesTests && (stoppedLine === undefined || test.lineNumber > stoppedLine)) {
			return [{ ...result(test.expression, test.lineNumber, method.name), state: 3,
				message: 'Not judged: a test stopped before this one' }];
		}
		return !isTimeoutReported && (isCached || crash !== undefined) ? [result(test.expression, test.lineNumber, method.name)] : [];
	}));
	const reportedLines = new Set([...reported].map((test) => test.line));
	return discovered.concat(printed.filter((test) => !reported.has(test) && (test.line === undefined || !reportedLines.has(test.line)))
		.map((test) => result(test.expression, test.line ?? methods.find((method) => method.name === test.method)?.lineNumber ?? 0,
			test.method, test)));
}

/** Issues printed by `strict check` as `file:line N: Rule: target`, line is zero based, each once: the tests it runs afterwards
 * print an error again. `file:line N: Hint: text` is advice about speed. */
export function checkIssues(output: string, root: string): CheckIssue[] {
	const issues = output.split(/\r?\n/).flatMap((line): Array<[string, CheckIssue]> => {
		const match = issuePattern.exec(line);
		const issue = match && { file: path.resolve(root, match[1]), line: Number(match[2]) - 1, rule: match[3], target: match[4] };
		return issue ? [[JSON.stringify(issue), issue.rule === 'Hint' ? { ...issue, isHint: true } : issue]] : [];
	});
	return [...new Map(issues).values()];
}

/** Lines `strict test <file> lines` printed as `Line Foo.strict:12 executed 340 times in 1.25 ms (self 0.40 ms)`, ms includes
 * the called methods, selfMs not, line is zero based. */
export function lineCounts(output: string, root: string): LineCount[] {
	return output.split(/\r?\n/).flatMap((line) => {
		const match = lineCount.exec(line);
		return match ? [{ file: path.resolve(root, match[1]), line: Number(match[2]) - 1, executions: Number(match[3]),
			ms: Number(match[4]), selfMs: Math.max(0, Number(match[5])) }] : [];
	});
}

export function lineValues(output: string, root: string): LineValue[] {
	return output.split(/\r?\n/).flatMap((line) => {
		const match = valueLine.exec(line);
		return match ? [{ file: path.resolve(root, match[1]), line: Number(match[2]) - 1, hits: Number(match[3]),
			name: match[4] ? undefined : match[6], value: match[4] ? undefined : match[7], each: match[4] ? match[5] : undefined }] : [];
	});
}

/** The files naming each type of sources and changed, every text is read once however many types changed. */
async function mentions(changed: string[], sources: Map<string, string>): Promise<Map<string, string[]>> {
	const naming = new Map([...changed, ...sources.keys()].map((file) => [typeNameFromPath(file), [] as string[]]));
	await inSlices(sources, ([file, text]) => new Set(text.match(/\w+/g)).forEach((word) => naming.get(word)?.push(file)));
	return naming;
}

/** The files naming a type of changed, then the ones naming those and so on. Common names add false matches. */
export async function dependents(changed: string[], sources: Map<string, string>, naming?: Map<string, string[]>): Promise<string[]> {
	naming ??= await mentions(changed, sources);
	const affected = new Set(changed);
	for (const file of affected) {
		naming.get(typeNameFromPath(file))?.forEach((other) => affected.add(other));
	}
	return [...affected].slice(new Set(changed).size);
}

/** Files to test again after changed: those whose passing run used it as Strict lists them (uses), the ones naming it first. For
 * files without a valid list (uses is undefined: failed, changed since or never tested) dependents guesses. */
export async function affectedFiles(changed: string[], sources: Map<string, string>, uses: (file: string) => boolean | undefined):
	Promise<string[]> {
	const own = new Set(changed);
	const naming = await mentions(changed, sources);
	const used = new Map<string, boolean | undefined>();
	await inSlices(sources.keys(), (file) => own.has(file) || used.set(file, uses(file)));
	const listed = [...used.keys()].filter((file) => used.get(file));
	const direct = new Set(changed.flatMap((file) => naming.get(typeNameFromPath(file))!));
	const guessed = [...used.values()].includes(undefined)
		? (await dependents(changed, sources, naming)).filter((file) => used.get(file) === undefined) : [];
	return [...listed.filter((file) => direct.has(file)), ...listed.filter((file) => !direct.has(file)), ...guessed];
}

/** Whether a folder of file, a path relative to the workspace, is one of folders (strict.onDemandFolders). */
export function isOnDemand(file: string, folders: string[]): boolean {
	return path.dirname(file).split(/[\\/]/).some((folder) => folders.includes(folder));
}
