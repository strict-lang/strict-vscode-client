import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	lastFailures, affectedFiles, checkIssues, crashLocation, crashText, dependents, errorRule, focusedQueue, gitIgnored, isOnDemand, lineCounts, lineValues,
	movedLine, nextProblem, runProcess, startProcess, stopProcess, testProcesses, testResults, trackedFolders,
	withoutLocation
} from '../../nativeCompiler';
import { isIgnoredBy } from '../../paths';
import { SlowValues } from '../../scrunchCache';

const adder = [
	'Add(first Number, second Number) Number',
	'\tAdder.Add(1, 2) is 4',
	'\tAdder.Add(2, 2) is 4',
	'\tfirst + second'
].join('\n');
const threeTests = adder.replace('\tfirst + second', '\tAdder.Add(3, 2) is 4\n\tfirst + second');
const overBudget = 'TestDurationMustNotExceedHundredMilliseconds: unit test exceeded 100 ms; use Slow(ReturnType) for explicit ' +
	'functional tests';

suite('native compiler', () => {
	test('explicit functional runs can disable the automatic timeout', async () => {
		const result = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 25)'], os.tmpdir(), { timeoutMs: 0 });
		assert.strictEqual(result.exitCode, 0, result.output);
	});

	test('started processes run below normal priority so many tests at once keep VS Code responsive', () => {
		const child = startProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], os.tmpdir());
		try {
			assert.strictEqual(os.getPriority(child.pid), os.constants.priority.PRIORITY_BELOW_NORMAL);
		} finally {
			stopProcess(child);
		}
	});
	test('testResults marks the failing is-test with expected and actual, the others pass', () => {
		const results = testResults(adder, 'file:///Adder.strict', {
			exitCode: 1, durationMs: 30,
			output: 'Test failed: Adder.Add(1, 2) is 4 in Add\n  got: 3\n' +
				'Test passed: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3 (0.01 ms)\n1 tests failed in Adder.strict\n'
		});
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state]), [[1, 0], [2, 1]]);
		assert.strictEqual(results[0].expected, '4');
		assert.strictEqual(results[0].actual, '3');
		assert.strictEqual(results[0].methodName, 'Add');
	});

	test('testResults maps a failure with its location to the test on that line', () => {
		const results = testResults(adder, 'file:///Adder.strict', {
			exitCode: 1, durationMs: 30,
			output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.01 ms)\n' +
				'Test failed: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3\n  got: 5\n1 tests failed in Adder.strict\n'
		});
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state]), [[1, 1], [2, 0]]);
		assert.strictEqual(results[1].actual, '5');
		assert.strictEqual(results[1].consoleOutput, undefined);
	});

	test('a too slow test is neither passed nor failed, and the method name stays the one before at', () => {
		const slow = { exitCode: 1, durationMs: 300, output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\n' +
			'Test too slow: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3 (300 ms)\n' +
			'0 tests failed, 1 too slow, 0 not judged in Adder.strict\n' };
		assert.strictEqual(crashText(slow), undefined);
		const results = testResults(adder, 'file:///Adder.strict', slow);
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.methodName, result.consoleOutput,
			result.durationMs, result.expected]), [[1, 1, 'Add', undefined, 0.02, undefined], [2, 2, 'Add', undefined, 300, undefined]]);
		assert.ok(results[1].message?.startsWith('Test too slow: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3'));
		const named = testResults(['Has Boolean', '\t3 is in (1, 2)', '\ttrue'].join('\n'), 'file:///Has.strict', {
			exitCode: 1, durationMs: 5, output: 'Test too slow: 3 is in (1, 2) in Has at Has.strict:line 2 ' +
				'(stopped, the tests after it in this process are not judged)\n1 tests failed, 1 too slow, 0 not judged in Has.strict\n' });
		assert.deepStrictEqual([named[0].methodName, named[0].expression, named[0].lineNumber, named[0].state],
			['Has', '3 is in (1, 2)', 1, 2]);
	});

	test('tests after a stopped one are not judged, so they are not passed', () => {
		const run = { exitCode: 2, durationMs: 400, output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\n' +
			'Test too slow: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3 (stopped, the tests after it in this process are not judged)\n' +
			'1 tests failed, 1 too slow, 1 not judged in Adder.strict\nTests not judged: 1 in this file, files not tested: 0\n' };
		assert.strictEqual(crashText(run), undefined);
		const results = testResults(threeTests, 'file:///Adder.strict', run);
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.consoleOutput]),
			[[1, 1, undefined], [2, 2, undefined], [3, 3, undefined]]);
		assert.strictEqual(results[2].message, 'Not judged: a test stopped before this one');
	});

	test('a pass line may carry a test count and stored, and both still pass every discovered test', () => {
		for (const output of ['All tests passed in Adder.strict, 13 tests', 'All tests passed in Adder.strict, 13 tests, stored',
			'All tests passed in Adder.strict, 1 test, stored', 'All tests passed in Adder.strict, stored',
			'All tests passed in Examples/Sum.strict, 0 tests']) {
			const run = { exitCode: 0, durationMs: 1, output };
			assert.strictEqual(crashText(run), undefined, output);
			assert.deepStrictEqual(testResults(adder, 'file:///Adder.strict', run).map((result) => [result.state, result.cached]),
				[[1, true], [1, true]], output);
		}
	});

	test('a file without unit tests is no crash and its slow or internal tests did not pass', () => {
		const slow = adder.replace('Add(first Number, second Number) Number', 'Add(first Number, second Number) Number slow');
		for (const output of ['No unit tests in Adder.strict\n', 'No unit tests in Adder.strict, 1 test of slow methods skipped\n',
			'3 internal tests not run in Adder.strict, strict test Adder.strict unit runs them\n']) {
			const run = { exitCode: 0, durationMs: 1, output };
			assert.strictEqual(crashText(run), undefined, output);
			assert.deepStrictEqual(testResults(slow, 'file:///Adder.strict', run), [], output);
			assert.deepStrictEqual(testResults(adder, 'file:///Adder.strict', run), [], output);
		}
	});

	test('the notice of an outdated compiler is neither console output nor part of an error', () => {
		for (const notice of [
			'C:\\Strict\\strict.exe is older than the Strict sources, strict build full updates it\n',
			'strict.exe is older than Strict sources, rebuilding\n',
			'C:\\Strict\\strict.exe is rebuilt by another strict right now, this command runs with the current one\n',
			'C:\\Strict\\strict.exe could not be rebuilt (exit code 3), it stays in use until the sources change\n',
			'C:\\Strict\\strict.exe can not build the pulled sources (exit code 3), building strict from the seed Compiler/Bootstrap.mlir\n'
		]) {
			const passed = { exitCode: 0, durationMs: 1, output: `${notice}All tests passed in Adder.strict, 2 tests, stored\n` };
			assert.deepStrictEqual(testResults(adder, 'file:///Adder.strict', passed).map((result) => result.consoleOutput),
				[undefined, undefined], notice);
			assert.strictEqual(crashText({ exitCode: 1, durationMs: 1, output: `${notice}./Adder.strict:line 4: NameNotFound: frst\n` }),
				'./Adder.strict:line 4: NameNotFound: frst', notice);
		}
	});

	test('step timing lines, build total summaries and profile lines are not treated as console output or errors', () => {
		const output = [
			'Building Adder.strict: changed Adder.strict',
			'01.2s: Checked 12 files',
			'00.8s: Emitted 42 functions (30 reused)',
			'02.3s: Compiled and linked',
			'  [build] Frontend / type inference: 0.1234 s',
			'Total: 04.3s, Adder.test.exe built',
			'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)',
			'Line Adder.strict:5 executed 1 times in 0.01 ms (self 0.01 ms)',
			'All tests passed in Adder.strict, 1 test'
		].join('\n');
		const run = { exitCode: 0, durationMs: 4300, output };
		assert.strictEqual(crashText(run), undefined);
		assert.deepStrictEqual(testResults(adder, 'file:///Adder.strict', run).map((result) =>
			[result.lineNumber, result.state, result.consoleOutput]), [[1, 1, undefined]]);
		assert.strictEqual(crashText({ exitCode: 1, durationMs: 100,
			output: '00.5s: Checked 12 files\n./Adder.strict:line 4: NameNotFound: frst\n' }),
		'./Adder.strict:line 4: NameNotFound: frst');
	});

	test('errorRule is the rule of an error before or after its location', () => {
		assert.strictEqual(errorRule('./Adder.strict:line 4: NameNotFound: frst'), 'NameNotFound');
		assert.strictEqual(errorRule('Error: ResultMustBeUsed: a.Stop in Queue.strict:line 66, use the value'), 'ResultMustBeUsed');
		assert.strictEqual(errorRule('ParsingFailed: number +* 2 in Bad.strict:5'), 'ParsingFailed');
		assert.strictEqual(errorRule('Strict crashed with exit code 1'), undefined);
	});

	test('crashLocation finds file-level errors without a line number such as UnresolvedLink', () => {
		assert.deepStrictEqual(
			crashLocation('UnresolvedLink: Strict/Text.Stepped in ./Bad.strict, taken from C:/Strict/Text.strict\n', 'C:\\Work'),
			{ file: path.resolve('C:\\Work', './Bad.strict'), line: 0 }
		);
	});

	test('a real strict test pass, with its count, stays a pass when the compiler also prints that it was not rebuilt', () => {
		const source = ['has queue Texts', 'has spoken Text = ""', 'constant Pair = Announcer(("a", "b"))', 'Advance Announcer',
			'\tPair.Advance.spoken is "a"', '\tPair.Advance.queue.Length is 1', '\tAnnouncer(queue - queue.First, queue.First)',
			'to Text', '\tPair.Advance to Text is "a, 1 queued"', '\tspoken + ", " + queue.Length + " queued"'].join('\n');
		const output = 'strict.exe is older than Strict sources, not rebuilt while obj/Strict.hold exists\n' +
			'Test passed: Pair.Advance.spoken is "a" in Advance at Examples/Announcer.strict:line 5 (0.17 ms)\n' +
			'Test passed: Pair.Advance.queue.Length is 1 in Advance at Examples/Announcer.strict:line 6 (0.05 ms)\n' +
			'Test passed: Pair.Advance to Text is "a, 1 queued" in to at Examples/Announcer.strict:line 9 (0.04 ms)\n' +
			'All tests passed in Examples/Announcer.strict, 3 tests\n';
		const run = { exitCode: 0, durationMs: 20, output };
		assert.strictEqual(crashText(run), undefined);
		const results = testResults(source, 'file:///Announcer.strict', run);
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.methodName, result.message]),
			[[4, 1, 'Advance', undefined], [5, 1, 'Advance', undefined], [8, 1, 'to', undefined]]);
	});

	test('testResults report only the lines Strict printed, a line it did not print is no test', () => {
		const results = testResults(adder, 'file:///Adder.strict', {
			exitCode: 0, durationMs: 30,
			output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\nAll tests passed in Adder.strict\n'
		});
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.durationMs]), [[1, 1, 0.02]]);
	});

	test('testResults pass every discovered test of a cached type, Strict printed only its summary', () => {
		const results = testResults(adder, 'file:///Adder.strict', { exitCode: 0, durationMs: 30, output: 'All tests passed in Adder.strict\n' });
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.cached]), [[1, 1, true], [2, 1, true]]);
	});

	test('testResults of a lines run are no crash, its build and line counts are no console output', () => {
		const results = testResults(adder, 'file:///Adder.strict', { exitCode: 0, durationMs: 900, output: 'Built ./Adder.test.exe\n' +
			'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\n' +
			'Line Adder.strict:5 executed 1 times in 0.01 ms (self 0.01 ms)\nAll tests passed in Adder.strict\n' });
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.consoleOutput, result.message]),
			[[1, 1, undefined, undefined]]);
	});

	test('up to date native tests passed without running again, slow and native ones too', () => {
		const source = `${adder}\nLoaded Number slow\n\tAdder.Loaded is 1\n\t1\nGenerated Number native\n\tAdder.Generated is 2\n\t2`;
		const upToDate = { exitCode: 0, durationMs: 30, output: 'Tests up to date: Adder.strict (last changed 2026-11-18 00:46) < ' +
			'Adder.test.exe (last build 2026-11-18 00:46)\n' };
		assert.strictEqual(crashText(upToDate), undefined);
		assert.deepStrictEqual(testResults(source, 'file:///Adder.strict', upToDate).map((result) => [result.lineNumber, result.state,
			result.cached, result.consoleOutput]), [1, 2, 5, 8].map((line) => [line, 1, true, undefined]));
		const unchanged = testResults(source, 'file:///Adder.strict', { exitCode: 0, durationMs: 30,
			output: 'Built ./obj/Adder.test.exe, unchanged\nTest passed: Adder.Generated is 2 in Generated at Adder.strict:line 9 (0 ms)\n' +
				'All tests passed in Adder.strict\n' });
		assert.deepStrictEqual(unchanged.map((result) => [result.lineNumber, result.state, result.consoleOutput]), [[8, 1, undefined]]);
	});

	test('a slow test passing after more than 1 s on the VM failed, Strict says to mark its method native', () => {
		const tooLong = 'Test failed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 took 2202 ms on the VM, slow tests may take ' +
			'1000 ms at most: mark the method native';
		const results = testResults(adder, 'file:///Adder.strict', { exitCode: 1, durationMs: 2300,
			output: `Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (2201.57 ms)\n${tooLong}\n` +
				'Test passed: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3 (0.01 ms)\n1 tests failed in Adder.strict\n' });
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.message, result.durationMs]),
			[[1, 0, tooLong, 2201.57], [2, 1, undefined, 0.01]]);
	});

	test('lineCounts are how often and how long each line ran, zero based', () => {
		assert.deepStrictEqual(lineCounts('Built ./A.test.exe\nLine Examples/A.strict:8 executed 4 times in 1.25 ms (self 0.40 ms)\r\n' +
			'Line Number.strict:40 executed 0 times in 0.00 ms (self -0.00 ms)\n', 'C:\\Strict'), [
			{ file: path.resolve('C:\\Strict', 'Examples/A.strict'), line: 7, executions: 4, ms: 1.25, selfMs: 0.4 },
			{ file: path.resolve('C:\\Strict', 'Number.strict'), line: 39, executions: 0, ms: 0, selfMs: 0 }]);
	});

	test('lineValues are how often each line ran with its value or its values per hit, zero based', () => {
		assert.deepStrictEqual(lineValues('Test passed: A.Sum is 8 in Sum at Examples/A.strict:line 2 (0.1 ms)\n' +
			'Value Examples/A.strict:line 8 hit 3 times: sum = 5 + 3 = 8\r\nValue Examples/A.strict:line 61 hit 7 times, each: false, true\n' +
			'Value Number.strict:line 4 hit 2 times\n', 'C:\\Strict').map((value) => [value.line, value.hits, value.name, value.value,
			value.each]), [[7, 3, 'sum', '5 + 3 = 8', undefined], [60, 7, undefined, undefined, 'false, true'],
			[3, 2, undefined, undefined, undefined]]);
	});

	test('runProcess returns the output and exit code', async () => {
		const run = await runProcess(process.execPath,
			['-e', 'console.log("first"); setTimeout(() => console.log("second"), 60)'], os.tmpdir());
		assert.strictEqual(run.exitCode, 0);
		assert.deepStrictEqual(run.output.split(/\r?\n/).filter(Boolean), ['first', 'second']);
	});

	test('runProcess writes input to the standard input of the process', async () =>
		assert.strictEqual((await runProcess(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], os.tmpdir(),
			{ input: 'has number\n' })).output, 'has number\n'));

	test('a process started at the lowest priority gives it to the ones it starts', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const print = 'console.log(require("os").getPriority())';
		const run = await runProcess(process.execPath, ['-e', `setTimeout(() => { ${print}; process.stdout.write(String(` +
			`require("child_process").execFileSync(process.execPath, ["-e", ${JSON.stringify(print)}]))) }, 200)`], os.tmpdir(),
		{ priority: os.constants.priority.PRIORITY_LOW });
		assert.deepStrictEqual(run.output.split(/\s+/).filter(Boolean).map(Number), [os.constants.priority.PRIORITY_LOW,
			os.constants.priority.PRIORITY_LOW], run.output);
	});

	test('runProcess stops the process when its signal aborts', async () => {
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 50);
		const run = await runProcess(process.execPath, ['-e', 'setTimeout(() => console.log("late"), 5000)'], os.tmpdir(),
			{ signal: abort.signal });
		assert.strictEqual(run.exitCode, -1);
		assert.ok(run.durationMs < 3000 && !run.output.includes('late'), run.output);
	});

	test('runProcess also stops the processes it started when its signal aborts', async () => {
		const abort = new AbortController();
		const started = path.join(os.tmpdir(), `strict-started-${process.pid}`);
		const poll = setInterval(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8') && abort.abort(), 10);
		const run = await runProcess(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], String(' +
			'require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 9000)"], { stdio: "ignore", ' +
			'detached: process.platform === "win32" }).pid)); setTimeout(() => {}, 9000)', started], os.tmpdir(),
			{ signal: abort.signal });
		clearInterval(poll);
		const id = Number(fs.readFileSync(started, 'utf8'));
		fs.rmSync(started);
		assert.ok(id > 0);
		const isRunning = () => {
			try {
				return process.kill(id, 0);
			} catch {
				return false;
			}
		};
		for (let waited = 0; isRunning() && waited < 3000; waited += 100) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		assert.ok(!isRunning(), run.output);
	});

	test('gitIgnored lists what git ignores in a folder or its repositories, isIgnoredBy also their content', async () => {
		const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-git-'));
		const repository = path.join(parent, 'Repository');
		fs.mkdirSync(repository);
		try {
			await runProcess('git', ['init', '-q'], repository);
			fs.writeFileSync(path.join(repository, '.gitignore'), 'artifacts/\nCopy.strict\n');
			for (const file of ['artifacts/Repros/Probe.strict', 'Games/Copy.strict', 'Games/Scene.strict']) {
				fs.mkdirSync(path.dirname(path.join(repository, file)), { recursive: true });
				fs.writeFileSync(path.join(repository, file), '');
			}
			const ignored = await gitIgnored(repository);
			assert.deepStrictEqual(['artifacts/Repros/Probe.strict', 'artifacts/New.strict', 'Games/Copy.strict', 'Games/Scene.strict']
				.map((file) => isIgnoredBy(path.join(repository, file), ignored)), [true, true, true, false]);
			assert.deepStrictEqual([...await gitIgnored(parent)].sort(), [...ignored].sort());
			assert.deepStrictEqual([...await gitIgnored(path.join(parent, 'NotCloned'))], []);
			const runs = [gitIgnored(repository), gitIgnored(repository)];
			await Promise.all(runs);
			assert.strictEqual(runs[0], runs[1], 'calls in flight share one git run');
		} finally {
			fs.rmSync(parent, { recursive: true, force: true });
		}
	});

	suite('trackedFolders', () => {
		let repository: string;
		setup(async () => {
			repository = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-git-'));
			for (const folder of ['Fonts/Kerning', 'Data', 'Release', 'tools', 'Fonts/Tools']) {
				fs.mkdirSync(path.join(repository, folder), { recursive: true });
				fs.writeFileSync(path.join(repository, folder, 'Font.strict'), '');
			}
			fs.writeFileSync(path.join(repository, 'Root.strict'), '');
			fs.writeFileSync(path.join(repository, '.gitignore'), 'Data/\n');
			await runProcess('git', ['init', '-q'], repository);
		});
		setup(() => runProcess('git', ['add', '.'], repository));
		teardown(() => fs.rmSync(repository, { recursive: true, force: true }));

		test('are those Strict looks in: tracked, upper case, not Release or Tools', async () => {
			assert.deepStrictEqual((await trackedFolders(repository)).sort(), ['.', 'Fonts/Kerning']);
			assert.deepStrictEqual(await trackedFolders(path.join(repository, 'NotCloned')), []);
		});
	});

	test('testResults expect true of a failed test without is', () => {
		const results = testResults(['has number', 'Falls Boolean', '\tPhysics(1).Falls', '\tnumber > 0'].join('\n'),
			'file:///Physics.strict', { exitCode: 1, durationMs: 30, output: 'Test failed: Physics(1).Falls in Falls at ' +
				'Physics.strict:line 3\n  got: false\n1 tests failed in Physics.strict\n' });
		assert.deepStrictEqual([results[0].expected, results[0].message], ['true', 'Expected true, got false']);
	});

	test('testResults take the duration Strict prints after a test', () => {
		const results = testResults(adder, 'file:///Adder.strict', {
			exitCode: 1, durationMs: 40,
			output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\n' +
				'Test failed: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3 (12.5 ms)\n  got: 5\n1 tests failed in Adder.strict\n'
		});
		assert.deepStrictEqual(results.map((result) => [result.state, result.durationMs]), [[1, 0.02], [0, 12.5]]);
		assert.strictEqual(results[1].actual, '5');
	});

	test('testResults fails every test with the exit code when Strict crashed before its summary', () => {
		const results = testResults(adder, 'file:///Adder.strict', { exitCode: 3221225477, durationMs: 30, output: '' });
		assert.deepStrictEqual(results.map((result) => result.state), [0, 0]);
		assert.ok(results[0].message?.includes('3221225477'));
	});

	test('testResults fails every test once with the error that stopped Strict, not again as console output', () => {
		const error = 'NameNotFound: LoadedUnitData used in ./WebWars/Scene.strict:8';
		const results = testResults(adder, 'file:///Adder.strict', { exitCode: 1, durationMs: 30, output: error + '\n' });
		assert.deepStrictEqual(results.map((result) => [result.state, result.message, result.consoleOutput]),
			[[0, error, undefined], [0, error, undefined]]);
	});

	test('testResults keeps the stack Strict prints after got with its failed test', () => {
		const results = testResults(adder, 'file:///Adder.strict', {
			exitCode: 1, durationMs: 30, output: 'Test failed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\n' +
				'  got: Error: Add\n\tat Adder.Add in Adder.strict:line 4\n\tat Adder.$Tests in Adder.strict:line 2\n' +
				'1 tests failed in Adder.strict\n'
		});
		assert.deepStrictEqual([results[0].actual, results[0].stackTrace, results[0].consoleOutput],
			['Error: Add', 'at Adder.Add in Adder.strict:line 4\nat Adder.$Tests in Adder.strict:line 2', undefined]);
	});

	test('testResults keeps the tests that passed before Strict crashed', () => {
		const results = testResults(adder, 'file:///Adder.strict', {
			exitCode: 3221225477, durationMs: 30, output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2\n'
		});
		assert.deepStrictEqual(results.map((result) => result.state), [1, 0]);
		assert.strictEqual(results[0].message, undefined);
		assert.strictEqual(results[0].consoleOutput, undefined);
		assert.ok(results[1].message?.includes('3221225477'));
	});

	test('testResults names the test that timed out instead of a crash, the later tests did not run', () => {
		const results = testResults(threeTests, 'file:///Adder.strict', {
			exitCode: -1, durationMs: 60000, output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2\nTimed out after 60 s'
		});
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state]), [[1, 1], [2, 0]]);
		assert.strictEqual(results[1].message, 'Timed out after 60 s in Adder.Add(2, 2) is 4 (line 3), later tests did not run');
	});

	test('testResults of a run stopped at an over budget test fail only that test, the later tests did not run', () => {
		const run = { exitCode: 1, durationMs: 300, output: 'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (0.02 ms)\n' +
			`Test failed: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3\n  got: ${overBudget}\n` };
		const results = testResults(threeTests, 'file:///Adder.strict', run);
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state, result.expected]), [[1, 1, undefined],
			[2, 0, undefined]]);
		assert.strictEqual(results[1].message, `${overBudget}, the tests after it did not run`);
		assert.strictEqual(crashText(run), undefined);
	});

	test('testResults keep the failure of a test Strict reported again as passed after its budget ran out', () => {
		const results = testResults(adder, 'file:///Adder.strict', { exitCode: 0, durationMs: 3000,
			output: `Test failed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2\n  got: ${overBudget}\n` +
				'Test passed: Adder.Add(1, 2) is 4 in Add at Adder.strict:line 2 (2036.06 ms)\n' +
				'Test passed: Adder.Add(2, 2) is 4 in Add at Adder.strict:line 3 (0.1 ms)\nAll tests passed in Adder.strict\n' });
		assert.deepStrictEqual(results.map((result) => [result.lineNumber, result.state]), [[1, 0], [2, 1]]);
	});

	test('testProcesses use the configured count or half the cores, also while VS Code is in the background', () => {
		const much = { free: 64 * 2 ** 30, total: 128 * 2 ** 30 };
		assert.deepStrictEqual([testProcesses(0, 16, much), testProcesses(3, 16, much), testProcesses(0, 1, much)], [8, 3, 1]);
	});

	test('testProcesses use at most a quarter of the free memory, a server keeps 20 GB free, none run without room', () => {
		const slots = (free: number, total: number, configured = 0) =>
			testProcesses(configured, 64, { free: free * 2 ** 30, total: total * 2 ** 30 });
		assert.deepStrictEqual([slots(8, 16), slots(4, 16), slots(1, 8), slots(0.7, 8)], [10, 5, 1, 0]);
		assert.deepStrictEqual([slots(64, 128), slots(22, 128), slots(20.1, 128), slots(5, 128)], [32, 10, 0, 0]);
		assert.deepStrictEqual([slots(4, 16, 20), slots(4, 16, 2)], [5, 2]);
	});

	test('withoutLocation leaves the file and line out of an error, only at its start', () => {
		assert.deepStrictEqual(['./Fleet/Match.strict:line 5: MethodNotFound: Ship.powr\nmore', 'ParsingFailed: x in A.strict:5',
			'Strict crashed with exit code 1'].map(withoutLocation), ['MethodNotFound: Ship.powr\nmore',
			'ParsingFailed: x in A.strict:5', 'Strict crashed with exit code 1']);
	});

	test('a file in an on demand folder at any depth is only tested on demand', () => {
		assert.deepStrictEqual(['Compiler/Mlir.strict', 'Games/Runtime/Loop.strict', 'Number.strict', 'Compilers/A.strict']
			.map((file) => isOnDemand(file, ['Compiler', 'Runtime'])), [true, true, false, false]);
	});

	test('crashText is the error Strict reports with its location, only real crashes name the exit code', () => {
		assert.strictEqual(crashText({ exitCode: 1, durationMs: 9, output: 'EmptyLineInsideMethod: Twice in ./A.strict:3\n' }),
			'EmptyLineInsideMethod: Twice in ./A.strict:3');
		assert.strictEqual(crashText({ exitCode: 139, durationMs: 9, output: '' }), 'Strict crashed with exit code 139');
		assert.strictEqual(crashText({ exitCode: 1, durationMs: 9, output: 'Unsupported native call DefaultProbe.Run\n' }),
			'Unsupported native call DefaultProbe.Run\nStrict crashed with exit code 1');
		assert.strictEqual(crashText({ exitCode: 0, durationMs: 9, output: 'All tests passed in A.strict' }), undefined);
		assert.strictEqual(crashText({ exitCode: 0, durationMs: 9, output: 'All tests passed in A.strict, 13 tests, stored' }), undefined);
		assert.strictEqual(crashText({ exitCode: 1, durationMs: 9,
			output: '0 tests failed, 1 too slow, 0 not judged in A.strict' }), undefined);
		assert.strictEqual(crashText({ exitCode: 1, durationMs: 9, output: 'Error: ResultMustBeUsed: a.Stop in Queue.strict:line 66, ' +
			'use the value\n\tat ErrorScope.Used in Bytecode/ErrorScope.strict:line 71\n\t... (skipped 12 lines)\n' +
			'\tat Strict.Ran in Cli/Strict.strict:line 82\n' }), 'Error: ResultMustBeUsed: a.Stop in Queue.strict:line 66, use the value');
	});

	test('crashLocation is the file and zero based line of the error Strict reports, also in another file', () => {
		const file = path.resolve('C:\\Strict', 'Examples', 'Bad.strict');
		assert.deepStrictEqual(crashLocation('ParsingFailed: number +* minimum in Examples/Bad.strict:5', 'C:\\Strict'), { file, line: 4 });
		assert.deepStrictEqual(crashLocation(`TypeNotFound: Foo used in ${file}:4 is not in this folder`, 'C:\\Strict'), { file, line: 3 });
		assert.deepStrictEqual(crashLocation('Error: ResultMustBeUsed: a.Stop in Examples/Other.strict:line 2, use the value',
			'C:\\Strict'), { file: path.resolve('C:\\Strict', 'Examples', 'Other.strict'), line: 1 });
		assert.strictEqual(crashLocation('Strict crashed with exit code 1', 'C:\\Strict'), undefined);
		assert.deepStrictEqual(crashLocation('Examples/Empty.strict:line 1: SourceIsEmpty: the file has no code, is it being written?',
			'C:\\Strict'), { file: path.resolve('C:\\Strict', 'Examples', 'Empty.strict'), line: 0 });
		assert.deepStrictEqual(crashLocation('Examples/Bag.strict:line 4: OperatorNeedsOneMember: prices is a Number, length',
			'C:\\Strict'), { file: path.resolve('C:\\Strict', 'Examples', 'Bag.strict'), line: 3 });
		const located = crashText({ exitCode: 1, durationMs: 4,
			output: 'Examples/Empty.strict:line 1: SourceIsEmpty: the file has no code, is it being written?\n' });
		assert.strictEqual(located, 'Examples/Empty.strict:line 1: SourceIsEmpty: the file has no code, is it being written?');
	});

	test('focusedQueue starts the file in front of the user and the check of its folder first, alone while it is tested', () => {
		const queue = [path.join('C:', 'A'), path.join('C:', 'A', 'One.strict'), path.join('C:', 'B', 'Two.strict'), path.join('C:', 'B'),
			path.join('C:', 'B', 'Three.strict')];
		const focus = path.join('C:', 'B', 'Three.strict');
		assert.deepStrictEqual(focusedQueue(queue, focus, 'testing'), [focus]);
		assert.deepStrictEqual(focusedQueue(queue, focus, 'red'), [focus, path.join('C:', 'B')]);
		assert.deepStrictEqual(focusedQueue(queue, focus, 'green'), [focus, path.join('C:', 'B'), ...queue.slice(0, 3)]);
		assert.deepStrictEqual(focusedQueue(queue, undefined, 'green'), queue);
	});

	test('nextProblem is the first problem elsewhere: errors stopping tests, then failed tests, then check issues', () => {
		const problems = [{ file: 'C:/B.strict', line: 9, message: 'MethodLengthMustNotExceedTwelve: Run', kind: 'check' as const },
			{ file: 'C:/C.strict', line: 2, message: 'Expected 4, got 3', kind: 'test' as const },
			{ file: 'C:/A.strict', line: 5, message: 'ResultMustBeUsed: a.Stop', kind: 'crash' as const }];
		assert.strictEqual(nextProblem(problems, undefined)?.file, 'C:/A.strict');
		assert.strictEqual(nextProblem(problems, 'c:\\A.strict')?.file, 'C:/C.strict');
		assert.strictEqual(nextProblem(problems.slice(0, 1), 'C:/B.strict'), undefined);
	});

	test('checkIssues reads file, zero based line, rule and target of each issue line', () => {
		const issues = checkIssues([
			'Examples\\Bad.strict:line 4: ExtraWhitespacesFoundAtBeginningOfLine: indent with tabs',
			'Examples/Bad.strict:line 1: UnusedMemberMustBeRemoved: width',
			'Examples/Bag.strict:line 5: MemberNeedsInstance: numbers',
			'Examples/Bag.strict:line 6: ArgumentMustNotBeChangedInItsCall: Show(tal, tal.Note(5))',
			'Examples/Bag.strict:line 7: ChangingCallNeedsConcreteType: shape.Move(5)',
			'Examples/Bag.strict:line 8: AmbiguousName: Count is a method and a type',
			'Examples/Bag.strict:line 9: ParameterHidesMemberUseDifferentName: value',
			'Validation issues: 7'
		].join('\n'), 'C:\\Strict');
		assert.deepStrictEqual(issues.map((issue) => [issue.line, issue.rule, issue.target]), [
			[3, 'ExtraWhitespacesFoundAtBeginningOfLine', 'indent with tabs'],
			[0, 'UnusedMemberMustBeRemoved', 'width'],
			[4, 'MemberNeedsInstance', 'numbers'],
			[5, 'ArgumentMustNotBeChangedInItsCall', 'Show(tal, tal.Note(5))'],
			[6, 'ChangingCallNeedsConcreteType', 'shape.Move(5)'],
			[7, 'AmbiguousName', 'Count is a method and a type'],
			[8, 'ParameterHidesMemberUseDifferentName', 'value']
		]);
		assert.strictEqual(issues[0].file, path.resolve('C:\\Strict', 'Examples', 'Bad.strict'));
	});

	test('checkIssues keep an error the tests of the check print again once, a speed hint is no issue', () => {
		const issues = checkIssues(['./Broken.strict:line 4: NameNotFound: nmber', 'Validation issues: 1',
			'Broken.strict:line 4: NameNotFound: nmber', '1 tests failed in ./Failing.strict'].join('\n'), 'C:\\Strict');
		assert.deepStrictEqual(issues.map((issue) => [issue.line, issue.rule, issue.target, issue.isHint]),
			[[3, 'NameNotFound', 'nmber', undefined]]);
		const hints = checkIssues('Validation issues: 0\nOracle.strict:line 6: Hint: Result loops over 64 bit numbers (numbers) one by one, ' +
			'a vector loop needs Float32s or value.Bits is 32', 'C:\\Strict');
		assert.deepStrictEqual(hints.map((issue) => [issue.line, issue.rule, issue.isHint]), [[5, 'Hint', true]]);
	});

	test('dependents follow type names transitively and skip unrelated files', async () => {
		const sources = new Map([
			['C:/Strict/Number.strict', 'has value'],
			['C:/Strict/Counter.strict', 'has number Number'],
			['C:/Strict/Examples/Clock.strict', 'has counter Counter'],
			['C:/Strict/Examples/Hello.strict', 'Run\n\tlogger.Log("Hi")']
		]);
		assert.deepStrictEqual(await dependents(['C:/Strict/Number.strict'], sources),
			['C:/Strict/Counter.strict', 'C:/Strict/Examples/Clock.strict']);
	});

	test('a change tests only files whose passing run used it, only files without one are guessed by name', async () => {
		const sources = new Map([
			['Menu.strict', 'has art'],
			['Failing.strict', 'has shop'],
			['Comment.strict', 'Run\n\tlogger.Log("Menu")'],
			['Game.strict', 'has shop'],
			['Shop.strict', 'has menu Menu']
		]);
		const used = new Map([['Comment.strict', false], ['Game.strict', true], ['Shop.strict', true]]);
		assert.deepStrictEqual(await affectedFiles(['Menu.strict'], sources, (file) => used.get(file)), ['Shop.strict', 'Game.strict']);
		sources.set('Failing.strict', 'has shop Shop');
		assert.deepStrictEqual(await affectedFiles(['Menu.strict'], sources, (file) => used.get(file)),
			['Shop.strict', 'Game.strict', 'Failing.strict']);
	});

	test('values that took too long are left alone for 10 minutes, less when the file or strict changes', () => {
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'strict-slow-')), 'Slow.strict');
		let now = 0;
		const slow = new SlowValues(() => now);
		try {
			fs.writeFileSync(file, 'has number');
			assert.strictEqual(slow.isPaused(file, 1), false);
			slow.add(file, 1);
			assert.deepStrictEqual([slow.isPaused(file, 1), slow.isPaused(file, 2)], [true, false]);
			now = 599000;
			assert.strictEqual(slow.isPaused(file, 1), true);
			now = 601000;
			assert.strictEqual(slow.isPaused(file, 1), false);
			slow.add(file, 1);
			fs.writeFileSync(file, 'has number\nhas text');
			assert.strictEqual(slow.isPaused(file, 1), false);
		} finally {
			fs.rmSync(path.dirname(file), { recursive: true, force: true });
		}
	});

	test('a pull asks once per file which changed and deleted ones it used', async () => {
		const sources = new Map(Array.from({ length: 300 }, (_, index) => [`Type${index}.strict`, `has number\nhas other Type${index + 1}`]));
		const changed = Array.from({ length: 100 }, (_, index) => `Type${index * 2}.strict`);
		let asked = 0;
		const affected = await affectedFiles([...changed, 'Type300.strict'], sources, (file) => {
			asked++;
			return changed.includes(`Type${Number(/\d+/.exec(file)![0]) + 1}.strict`) || file === 'Type299.strict';
		});
		assert.strictEqual(asked, 200);
		assert.deepStrictEqual(affected, [...Array.from({ length: 99 }, (_, index) => `Type${index * 2 + 1}.strict`), 'Type299.strict']);
	});

	test('a finding of a check follows its line when the file was edited meanwhile, one on an edited line waits for the next check', () => {
		const before = 'has number\nFirst Number\n\tnumber + 7\nLast Number\n\tnumber * 9\n';
		const after = before.replace('\tnumber + 7\n', '\tconstant added = 7\n\tnumber + added\n');
		assert.deepStrictEqual([0, 1, 2, 3, 4].map((line) => movedLine(before, after, line)), [0, 1, undefined, 4, 5]);
		assert.deepStrictEqual([0, 1, 3].map((line) => movedLine(after, before, line)), [0, 1, undefined]);
		assert.strictEqual(movedLine(before, before, 2), 2);
	});

	test('strict test --last tells red tests with what they got, errors and files not tested yet', () => {
		const project = path.resolve('Project');
		assert.deepStrictEqual(lastFailures(['Test failed: Score(4).Points is 9 in Points at Engine/Score.strict:line 3 (0.1 ms)', '  got: 8',
			'1 tests failed in ./Engine/Score.strict', 'Test failed: 3 is in (1, 2) in Has at Has.strict:line 5', '  got: false',
			'\tat Number.Half in Number.strict:line 7', './Engine/Level.strict:line 4: NameNotFound: numbr',
			'Not tested yet: ./Engine/Open.strict', ''].join('\r\n'), project), {
			failures: [{ file: path.join(project, 'Engine', 'Score.strict'), line: 2, message: 'Score(4).Points is 9, got 8' },
				{ file: path.join(project, 'Has.strict'), line: 4, message: '3 is in (1, 2), got false' },
				{ file: path.join(project, 'Engine', 'Level.strict'), line: 3, message: 'NameNotFound: numbr' }],
			untested: [path.join(project, 'Engine', 'Open.strict')] });
		assert.deepStrictEqual(lastFailures('All tests of the last build passed\n', project), { failures: [], untested: [] });
	});
});
