import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildPlatforms, detectedTasks, nativeGame, releasePlatforms, runMethods, runTargets, taskCommand, testsLater } from '../../tasks';

suite('tasks', () => {
	test('native game runs where strict build delivers it, beside its source and Content', () => {
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-native-game-'));
		try {
			const game = path.join(folder, 'WebWars.strict');
			assert.strictEqual(nativeGame(game), undefined);
			fs.mkdirSync(path.join(folder, 'Content'));
			if (process.platform !== 'win32') { assert.strictEqual(nativeGame(game), undefined); return; }
			assert.deepStrictEqual(nativeGame(game), { file: path.join(folder, 'WebWars.exe'), cwd: folder });
		} finally { fs.rmSync(folder, { recursive: true, force: true }); }
	});

	test('folder actions prefer its named program and otherwise offer runnable files', () => {
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-programs-'));
		try {
			const write = (name: string) => fs.writeFileSync(path.join(folder, name + '.strict'), 'Run\n\t0');
			const games = path.join(folder, 'Games'), game = path.join(games, 'LogoApp');
			fs.mkdirSync(game, { recursive: true });
			fs.writeFileSync(path.join(game, 'LogoApp.strict'), 'Run\n\t0');
			assert.deepStrictEqual(runTargets(games), [path.join(game, 'LogoApp.strict')]);
			fs.writeFileSync(path.join(game, 'LogoInput.strict'), 'Value Number\n\t1');
			assert.deepStrictEqual(runTargets(path.join(game, 'LogoInput.strict')), [path.join(game, 'LogoApp.strict')]);
			write('Other');
			assert.deepStrictEqual(runTargets(folder), [path.join(folder, 'Other.strict')]);
			write(path.basename(folder));
			assert.deepStrictEqual(runTargets(folder), [path.join(folder, path.basename(folder) + '.strict')]);
			assert.deepStrictEqual(runTargets(path.join(folder, 'Other.strict')), [path.join(folder, 'Other.strict')]);
			assert.deepStrictEqual(runTargets(path.join(folder, 'missing')), []);
		} finally { fs.rmSync(folder, { recursive: true, force: true }); }
	});

	let tempRoot: string;

	setup(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-tasks-'));
	});

	teardown(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	test('buildPlatforms includes web edit, fast, library, iOS on macOS and platform defaults', () => {
		const argsOf = (platform: NodeJS.Platform) => buildPlatforms(platform).map((item) => item.args);
		assert.deepStrictEqual(argsOf('win32'), [['web'], ['web', 'edit'], ['android'], ['fast'], ['library'], ['windows'], []]);
		assert.deepStrictEqual(argsOf('darwin'), [['web'], ['web', 'edit'], ['android'], ['ios'], ['fast'], ['library'], []]);
		assert.deepStrictEqual(argsOf('linux'), [['web'], ['web', 'edit'], ['android'], ['fast'], ['library'], []]);
	});

	test('taskCommand runs in the project with / paths and the base types before arguments, update in its folder', () => {
		const repository = path.join(tempRoot, 'DeltaEngine');
		fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
		const games = path.join(repository, 'Games');
		const root = path.join(tempRoot, 'Strict');
		fs.mkdirSync(root);
		fs.writeFileSync(path.join(root, 'Any.strict'), '');
		assert.deepStrictEqual(taskCommand({ type: 'strict', file: 'Samples/Demo.strict', args: ['Data'] }, games, [games], root),
			{ name: 'Run Demo', args: ['Games/Samples/Demo.strict', root.split(path.sep).join('/'), 'Data'], cwd: repository });
		assert.deepStrictEqual(taskCommand({ type: 'strict', file: 'Sum.strict', args: ['5'] }, root, [root], root),
			{ name: 'Run Sum', args: ['Sum.strict', '.', '5'], cwd: root });
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'test', file: '.' }, repository, [repository], root),
			{ name: 'test DeltaEngine', args: ['test', '.'], cwd: repository });
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'update', file: 'Games' }, repository, [repository], root),
			{ name: 'update Games', args: ['update', '.'], cwd: games });
		const work = path.join(tempRoot, 'Work');
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'build', file: 'Hello.strict' }, work, [work], root),
			{ name: 'build Hello.strict', args: ['build', 'Hello.strict'], cwd: work });
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'build', file: repository }, work, [work], root),
			{ name: `build ${path.basename(repository)}`, args: ['build'], cwd: repository });
	});

	test('run starts on the VM with its arguments in the folder of its program', () => {
		const game = path.join(tempRoot, 'Played', 'Games', 'Torin');
		fs.mkdirSync(path.join(game, 'Content'), { recursive: true });
		fs.mkdirSync(path.join(tempRoot, 'Played', '.git'));
		const played = path.join(tempRoot, 'Played');
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'run', file: 'Games/Torin/Torin.strict' }, played, [played], tempRoot),
			{ name: 'run Torin.strict', args: ['run', 'Torin.strict'], cwd: game });
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'run', file: 'Games/Sum.strict', args: ['5'] }, played, [played], tempRoot),
			{ name: 'run Sum.strict', args: ['run', 'Sum.strict', '5'], cwd: path.join(played, 'Games') });
		const plain = path.join(tempRoot, 'WithoutGit');
		assert.deepStrictEqual(taskCommand({ type: 'strict', command: 'run', file: 'Apps/Sum.strict' }, plain, [plain], tempRoot),
			{ name: 'run Sum.strict', args: ['run', 'Apps/Sum.strict'], cwd: plain }, 'Strict finds types of other folders only from there');
	});

	test('a helper file runs the program of its folder or of one above it, several programs are all offered', () => {
		const project = path.join(tempRoot, 'Helped');
		const write = (name: string, source: string) => {
			fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
			fs.writeFileSync(path.join(project, name), source);
			return path.join(project, name);
		};
		const run = 'Run\n\tlogger.Log(1)\n';
		const help = 'has number\n';
		const rocket = write('Games/Rocket/Rocket.strict', run);
		write('Games/Rocket/Checks.strict', run);
		const several = [write('Tools/First.strict', run), write('Tools/Second.strict', run)];
		assert.deepStrictEqual(runTargets(write('Games/Rocket/Flight/Wing.strict', help), project), [rocket]);
		assert.deepStrictEqual(runTargets(write('Games/Rocket/Ship.strict', help), project), [rocket]);
		assert.deepStrictEqual(runTargets(path.join(project, 'Games/Rocket/Checks.strict'), project), [path.join(project, 'Games/Rocket/Checks.strict')]);
		assert.deepStrictEqual(runTargets(write('Tools/Helper.strict', help), project), several);
		assert.deepStrictEqual(runTargets(path.join(project, 'Tools'), project), several);
		const alone = write('Library/Alone.strict', help);
		assert.deepStrictEqual(runTargets(alone, path.join(project, 'Library')), [alone], 'not above the project');
	});

	test('a Run with tests is a program when it needs no values, returns nothing or an exit code', () => {
		const isProgram = (header: string) => runMethods(`${header}\n\tRun(0, 5) is Error("Unsupported: 5")\n\tlogger.Log(1)\n`).length === 1;
		for (const header of ['Run(abortAfterFrame Number = 0, headless Boolean = false)', 'Run slow', 'Run Number', 'Run(arguments Texts) Number slow']) {
			assert.ok(isProgram(header), header);
		}
		for (const header of ['Run(tool Text, seconds Number) ProcessResult slow', 'Run List(Particle)', 'Run(path Text)', 'Run Text native']) {
			assert.ok(!isProgram(header), header);
		}
	});

	test('releasePlatforms start with the own platform, each with its strict build option and Release folder', () => {
		const optionsOf = (platform: NodeJS.Platform) => releasePlatforms(platform).map((item) => `${item.option} ${item.label}`);
		assert.deepStrictEqual(optionsOf('win32'), ['windows Windows', 'linux Linux', 'web Web', 'android Android']);
		assert.deepStrictEqual(optionsOf('linux'), ['linux Linux', 'web Web', 'android Android']);
		assert.deepStrictEqual(optionsOf('darwin'), ['macos MacOS', 'web Web', 'android Android', 'ios iOS']);
	});

	test('runMethods are the Run methods without tests, Run(numbers) needs arguments', () => {
		const source = ['Run(position Number) Number', '\tGray.Run(0) is 0', '\tposition', 'Run(numbers)',
			'\tlogger.Log(numbers)'].join('\n');
		assert.deepStrictEqual(runMethods(source).map((method) => [method.lineNumber, method.runnable]), [[3, false]]);
	});

	test('detectedTasks test and check the folder, build the current file and run every program without arguments', async () => {
		const write = (file: string, lines: string[]) => {
			fs.mkdirSync(path.dirname(path.join(tempRoot, file)), { recursive: true });
			fs.writeFileSync(path.join(tempRoot, file), lines.join('\n'));
		};
		write('Hello.strict', ['Run', '\tlogger.Log("Hi")']);
		write('Sum.strict', ['Run(numbers)', '\tlogger.Log(numbers.Sum)']);
		write('Tested.strict', ['Run', '\t5 is 5', '\tlogger.Log(5)']);
		write(path.join('Shapes', 'Square.strict'), ['Run', '\tlogger.Log(4)']);
		const names = (await detectedTasks(tempRoot, path.join(tempRoot, 'Sum.strict'))).map((task) => [task.command, task.file]);
		assert.deepStrictEqual(names.sort(), [[undefined, 'Hello.strict'], [undefined, path.join('Shapes', 'Square.strict')],
			['build', 'Sum.strict'], ['check', '.'], ['test', '.']].sort());
		assert.ok(!(await detectedTasks(tempRoot, path.join(os.tmpdir(), 'Other.strict'))).some((task) => task.command === 'build'));
	});

	test('executables strict swaps beside a source are hidden like the executable itself', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
		const hidden = manifest.contributes.configurationDefaults['files.exclude'];
		assert.deepStrictEqual([hidden['**/*.new.exe'], hidden['**/*.old.exe']], [true, true]);
	});

	test('failed tests are no problems of a build or program that leaves them to the background, its errors are', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
		const isProblem = (name: string, line: string) => new RegExp(manifest.contributes.problemMatchers.find(
			(matcher: { name: string }) => matcher.name === name).pattern.regexp).test(line);
		for (const name of ['strict-run', 'strict-build']) {
			assert.ok(isProblem(name, 'Examples/Bag.strict:line 4: NameNotFound: prces'));
			assert.ok(isProblem(name, 'ParsingFailed: number * * 2 in ./../Work/Broken.strict:4'));
			for (const line of ['Tests of the last build failed:', 'Test failed: Score(4).Points is 9 in Points at Engine/Score.strict:line 3 (0.1 ms)',
				'  got: 8', '1 tests failed in ./Engine/Score.strict']) {
				assert.ok(!isProblem(name, line), line);
			}
		}
		const frame = '\tat Character.from in Character.strict:line 10';
		assert.deepStrictEqual(['strict-run', 'strict-build'].map((name) => isProblem(name, frame)), [true, false]);
	});

	test('only a plain or fast build leaves its tests to the background', () => {
		const build = (...args: string[]) => testsLater({ type: 'strict', command: 'build', file: 'A.strict', args });
		assert.deepStrictEqual([build(), build('fast'), build('web'), build('windows'), testsLater({ type: 'strict', command: 'test', file: '.' }),
			testsLater({ type: 'strict', file: 'A.strict' })], [true, true, false, false, false, false]);
	});

	test('the $strict problem matcher reads check issues, failed tests, errors and stack frames, not passed tests', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
		const matcher = manifest.contributes.problemMatchers?.find((candidate: { name: string }) => candidate.name === 'strict');
		const problem = (line: string) => {
			const match = new RegExp(matcher?.pattern.regexp ?? '$^').exec(line);
			return match && [match[matcher.pattern.file], Number(match[matcher.pattern.line]), match[matcher.pattern.message]];
		};
		assert.deepStrictEqual(problem('../Work/Unused.strict:line 2: UnusedMemberMustBeRemoved: unused'),
			['../Work/Unused.strict', 2, 'UnusedMemberMustBeRemoved: unused']);
		assert.deepStrictEqual(problem('Test failed: Adder(1, 2).Add is 4 in Add at Examples/Adder.strict:line 4 (0.02 ms)'),
			['Examples/Adder.strict', 4, 'Test failed: Adder(1, 2).Add is 4 in Add']);
		assert.deepStrictEqual(problem('Test failed: 3 is in (1, 2) in Has at Has.strict:line 3'),
			['Has.strict', 3, 'Test failed: 3 is in (1, 2) in Has']);
		assert.deepStrictEqual(problem('ParsingFailed: number * * 2 in ./../Work/Broken.strict:4'),
			['./../Work/Broken.strict', 4, 'ParsingFailed: number * * 2']);
		assert.deepStrictEqual(problem('\tat Character.from in Character.strict:line 10'), ['Character.strict', 10, 'at Character.from']);
		assert.strictEqual(problem('Test passed: Adder(1, 2).Add is 3 in Add at Examples/Adder.strict:line 4 (0.02 ms)'), null);
		assert.strictEqual(problem('1 tests failed in Examples/Adder.strict'), null);
		assert.strictEqual(problem('No unit tests in Examples/Adder.strict'), null);
		assert.strictEqual(problem('Oracle.strict:line 6: Hint: Result loops over 64 bit numbers (numbers) one by one'), null);
		assert.strictEqual(problem('Test too slow: Adder(1, 2).Add is 4 in Add at Examples/Adder.strict:line 4 (300 ms)'), null);
		assert.strictEqual(problem('Test too slow: 3 is in (1, 2) in Has at Has.strict:line 3 (stopped, the tests after it in this process are not judged)'), null);
		assert.strictEqual(problem('0 tests failed, 1 too slow, 0 not judged in Examples/Adder.strict'), null);
		assert.strictEqual(problem('All tests passed in Adder.strict, 13 tests, stored'), null);
		assert.strictEqual(problem('05.9s: MLIR emission'), null);
		assert.strictEqual(problem('Total: 04.3s, Adder.exe built'), null);
		assert.strictEqual(problem('  [build] Verified Examples/Adder.strict: 0.1234 s'), null);
		assert.strictEqual(problem('Building Examples/Adder.strict: changed Adder.strict'), null);
		assert.deepStrictEqual(problem('Examples/Bag.strict:line 4: OperatorNeedsOneMember: prices is a Number'),
			['Examples/Bag.strict', 4, 'OperatorNeedsOneMember: prices is a Number']);
		assert.deepStrictEqual(problem('Examples/Empty.strict:line 1: SourceIsEmpty: the file has no code, is it being written?'),
			['Examples/Empty.strict', 1, 'SourceIsEmpty: the file has no code, is it being written?']);
	});
});
