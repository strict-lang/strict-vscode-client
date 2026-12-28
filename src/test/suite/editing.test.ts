import * as assert from 'assert';
import childProcess = require('child_process');
import * as fs from 'fs';
import os = require('os');
import * as path from 'path';
import * as vscode from 'vscode';
import { compilerFile, findStrictRoot } from '../../paths';
import { strictBinaryPath } from '../../scrunchCache';

const adder = 'has number\nTwice Number\n\tAdder(3).Twice is 6\n\tnumber * 2\n';

suite('editing with the installed strict', function () {
	this.timeout(60000);
	let folder: string;
	let failedTests: () => Array<{ file: string; line: number; message: string }>;
	let isHeld: () => boolean;
	let playing: () => string | undefined;
	suiteSetup(async () => {
		folder = path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'Editing');
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, 'Adder.strict'), adder);
		fs.writeFileSync(path.join(folder, 'Greeting.strict'), 'Run\n\tlogger.Log("Hi")\n');
		const extension = await vscode.extensions.getExtension('strict-lang.strict-language')!.activate();
		({ failedTests, isHeld, playing } = extension);
		await extension.ready;
	});

	const open = async (name: string) => {
		const document = await vscode.workspace.openTextDocument(path.join(folder, name));
		await vscode.window.showTextDocument(document);
		return document;
	};
	const problems = (document: vscode.TextDocument) => vscode.languages.getDiagnostics(document.uri).map((problem) =>
		`${problem.range.start.line + 1} ${typeof problem.code === 'object' ? problem.code.value : problem.code}: ${problem.message}`);
	const until = async (what: string, isDone: () => boolean, state: () => unknown) => {
		for (const start = Date.now(); !isDone();) {
			assert.ok(Date.now() - start < 10000, `${what} took more than 10 s: ${JSON.stringify(state())}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};

	test('typing an unknown name shows its error, Change to repairs it', async () => {
		const document = await open('Adder.strict');
		const at = new vscode.Range(3, 1, 3, 7);
		await vscode.window.activeTextEditor!.edit((edit) => edit.replace(at, 'numbr'));
		await until('The error', () => problems(document).length > 0, () => problems(document));
		assert.match(problems(document).join('\n'), /^4 NameNotFound: .*numbr/);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.strictEqual(problems(document).length, 1, `test and check found the same error: ${problems(document).join(', ')}`);
		assert.doesNotMatch(problems(document)[0], /Adder\.strict|line/, 'the editor shows file and line already');
		const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', document.uri, at);
		const change = actions.find((action) => action.title === 'Change to number');
		assert.ok(change?.edit, actions.map((action) => action.title).join(', '));
		assert.ok(await vscode.workspace.applyEdit(change.edit));
		assert.strictEqual(document.getText().replace(/\r/g, ''), adder);
		await until('The repair', () => problems(document).length === 0, () => problems(document));
	});

	test('tests wait while memory is short and start when some is free again', async () => {
		const document = await open('Adder.strict');
		const at = new vscode.Range(3, 1, 3, 7);
		const freemem = os.freemem;
		Object.assign(os, { freemem: () => 0 });
		try {
			await vscode.window.activeTextEditor!.edit((edit) => edit.replace(at, 'numbr'));
			await new Promise((resolve) => setTimeout(resolve, 3000));
			assert.deepStrictEqual(problems(document), []);
		} finally {
			Object.assign(os, { freemem });
		}
		await until('The error', () => problems(document).length > 0, () => problems(document));
		await vscode.window.activeTextEditor!.edit((edit) => edit.replace(new vscode.Range(3, 1, 3, 6), 'number'));
		await until('The repair', () => problems(document).length === 0, () => problems(document));
	});

	test('a failing test shows what it got while typing', async () => {
		const document = await open('Adder.strict');
		await vscode.window.activeTextEditor!.edit((edit) => edit.replace(new vscode.Range(3, 10, 3, 11), '3'));
		await until('The failure', () => failedTests().length > 0, () => problems(document));
		assert.deepStrictEqual(failedTests().map((failed) => [path.basename(failed.file), failed.line, failed.message]),
			[['Adder.strict', 2, 'Expected 6, got 9']]);
		await vscode.window.activeTextEditor!.edit((edit) => edit.replace(new vscode.Range(3, 10, 3, 11), '2'));
		await until('The repair', () => failedTests().length === 0, failedTests);
	});

	test('a program without tests has no problem', async () => {
		const document = await open('Greeting.strict');
		await vscode.commands.executeCommand('strict-vscode-client.scrunch.timeAll');
		assert.deepStrictEqual(problems(document), []);
	});

	test('F5 on a game starts it at once on the VM in its folder without a build, Stop ends it', async () => {
		const game = path.join(folder, 'Playing'), played = path.join(game, 'played.txt');
		fs.mkdirSync(path.join(game, 'Content'), { recursive: true });
		fs.writeFileSync(path.join(game, 'Playing.strict'), 'Run\n\tfor as long as File("played.txt").Exists is false or ' +
			'File("played.txt").Exists\n\t\tFile("played.txt").Write("played")\n');
		const running = () => vscode.tasks.taskExecutions.filter((execution) => execution.task.name === 'run Playing.strict').length;
		await vscode.commands.executeCommand('strict-vscode-client.runFile', vscode.Uri.file(game));
		await until('The start', () => fs.existsSync(played), () => fs.readdirSync(game));
		assert.ok(!fs.existsSync(path.join(game, 'Playing.exe')) && !isHeld(), 'nothing is built, tests go on');
		assert.strictEqual(running(), 1);
		await vscode.commands.executeCommand('strict-vscode-client.stop');
		await until('The stop', () => running() === 0, running);
		let written = 0;
		await until('The end of its writing', () => written === (written = fs.statSync(played).mtimeMs), () => written);
	});

	const write = (name: string, ...lines: string[]) => {
		const file = path.join(folder, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, lines.join('\n') + '\n');
		return vscode.Uri.file(file);
	};
	const play = (uri?: vscode.Uri) => vscode.commands.executeCommand('strict-vscode-client.runFile', uri);
	const stop = () => vscode.commands.executeCommand('strict-vscode-client.stop');

	test('Stop ends a program with the processes it started, Play works again after it', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const child = path.join(folder, 'Parenting', 'child.txt');
		const parent = write('Parenting/Parenting.strict', 'Run',
			'\tignore(Process("C:/Windows/System32/cmd.exe").Start("/c ping -n 60 127.0.0.1 > child.txt"))', '\tProcess.Wait(60)');
		fs.mkdirSync(path.join(path.dirname(child), 'Content'));
		for (const round of ['first', 'again']) {
			await play(parent);
			await until(`The child ${round}`, () => fs.existsSync(child) && fs.statSync(child).size > 0, playing);
			assert.throws(() => fs.rmSync(child), 'it is written to');
			assert.strictEqual(playing(), 'run Parenting.strict');
			await stop();
			assert.strictEqual(playing(), undefined);
			fs.rmSync(child);
			assert.strictEqual(vscode.tasks.taskExecutions.length, 0);
		}
	});

	test('Stop while a program is compiled, Stop twice and Play over a running program leave no old one running', async () => {
		const ticks = (name: string) => fs.statSync(path.join(folder, name, 'ticks.txt'), { throwIfNoEntry: false })?.size ?? 0;
		const ticking = (name: string) => write(`${name}/${name}.strict`, 'Run', '\tfor Range(0, 600)',
			`\t\tFile("Editing/${name}/ticks.txt").Append("tick ")`, '\t\tProcess.Wait(0.05)');
		const [first, second] = [ticking('Ticker'), ticking('Tocker')];
		for (const wait of [0, 40, 150]) {
			fs.appendFileSync(first.fsPath, `Changed${wait === 0 ? 'A' : wait === 40 ? 'B' : 'C'} Number\n\t${wait}\n`);
			void play(first);
			await new Promise((resolve) => setTimeout(resolve, wait));
			await Promise.all([stop(), stop()]);
			assert.deepStrictEqual([playing(), vscode.tasks.taskExecutions.length], [undefined, 0]);
		}
		await play(first);
		await until('The first', () => ticks('Ticker') > 0, playing);
		await play(second);
		await until('The second', () => ticks('Tocker') > 0, playing);
		const before = ticks('Ticker');
		await play(second);
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.deepStrictEqual([ticks('Ticker'), playing(), vscode.tasks.taskExecutions.length], [before, 'run Tocker.strict', 1]);
		await stop();
		const after = ticks('Tocker');
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.strictEqual(ticks('Tocker'), after);
	});

	test('two Plays at once leave one program, the last one, a program that ends by itself is not stoppable any more', async () => {
		const lasting = ['One', 'Two'].map((name) => write(`Piled/${name}.strict`, 'Run', '\tProcess.Wait(60)'));
		await Promise.all([play(lasting[0]), play(lasting[0]), play(lasting[1])]);
		assert.deepStrictEqual([playing(), vscode.tasks.taskExecutions.map((execution) => execution.task.name)], ['run Two.strict', ['run Two.strict']]);
		await play(lasting[1]);
		assert.deepStrictEqual(vscode.tasks.taskExecutions.map((execution) => execution.task.name), ['run Two.strict']);
		await Promise.all([play(lasting[0]), stop()]);
		assert.deepStrictEqual([playing(), vscode.tasks.taskExecutions.length], [undefined, 0], 'Stop also ends a Play that is just starting');
		await play(write('Piled/Short.strict', 'Run', '\tlogger.Log("short")'));
		await until('The end', () => playing() === undefined, playing);
	});

	test('a Play whose file opens late does not end the program of a newer Play', async () => {
		const [late, newer] = ['Slow', 'Newer'].map((name) => write(`Overtaken/${name}.strict`, 'Run', '\tProcess.Wait(60)'));
		const { openTextDocument } = vscode.workspace;
		let opened = () => {};
		const opening = new Promise<void>((resolve) => opened = resolve);
		Object.assign(vscode.workspace, { openTextDocument: async (uri: vscode.Uri) => {
			if (uri.fsPath === late.fsPath) { await opening; }
			return openTextDocument(uri);
		} });
		try {
			const first = play(late);
			await play(newer);
			assert.strictEqual(playing(), 'run Newer.strict');
			opened();
			await first;
			assert.deepStrictEqual([playing(), vscode.tasks.taskExecutions.map((execution) => execution.task.name)], ['run Newer.strict', ['run Newer.strict']]);
		} finally {
			Object.assign(vscode.workspace, { openTextDocument });
			await stop();
		}
	});

	test('Play offers once after a pull of Strict to build it, then starts the program with the new one', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const program = write('Pulling/Pulling.strict', 'Run', '\tProcess.Wait(60)');
		const root = path.join(folder, '..', 'obj', 'Pulled');
		const installed = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'))!;
		fs.mkdirSync(path.join(root, 'Compiler'), { recursive: true });
		for (const name of fs.readdirSync(installed).filter((file) => file.endsWith('.strict') || file === compilerFile)) {
			fs.copyFileSync(path.join(installed, name), path.join(root, name));
		}
		fs.writeFileSync(path.join(root, '.gitignore'), 'obj/\n*.exe\n');
		fs.writeFileSync(path.join(root, 'Compiler', 'Strict.strict'), 'Run\n');
		let seconds = 1900000000;
		const git = (...args: string[]) => childProcess.execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...args],
			{ cwd: root, windowsHide: true, env: { ...process.env, GIT_COMMITTER_DATE: `${seconds += 100} +0000` } });
		const pull = () => {
			git('commit', '-q', '--allow-empty', '-m', 'next');
			git('update-ref', 'refs/remotes/origin/main', 'HEAD');
			git('reset', '-q', '--hard', 'HEAD~1');
			git('merge', '-q', 'origin/main');
		};
		git('init', '-q');
		git('add', '.');
		git('commit', '-q', '-m', 'first');
		pull();
		const { showErrorMessage } = vscode.window;
		const { executeTask } = vscode.tasks;
		const messages: string[] = [];
		const built: Array<{ cwd?: string; args: string[] }> = [];
		let answer: string | undefined = 'Build Strict and start';
		let code = 0;
		Object.assign(vscode.window, { showErrorMessage: async (message: string) => { messages.push(message); return answer; } });
		Object.assign(vscode.tasks, { executeTask: (task: vscode.Task) => {
			if (task.name === 'build Pulled') {
				const { args, options } = task.execution as vscode.ProcessExecution;
				built.push({ cwd: options?.cwd, args });
				task.execution = new vscode.ProcessExecution('cmd.exe', ['/c', `exit ${code}`]);
			}
			return executeTask(task);
		} });
		const settings = vscode.workspace.getConfiguration('strict');
		await settings.update('root', root, vscode.ConfigurationTarget.Workspace);
		try {
			await play(program);
			assert.deepStrictEqual([messages, built.map(({ args }) => args), playing()],
				[[`${compilerFile} is older than the pulled Strict.`], [['build']], 'run Pulling.strict']);
			assert.strictEqual(path.relative(root, built[0].cwd!), '');
			await play(program);
			assert.deepStrictEqual([messages.length, built.length, playing()], [1, 1, 'run Pulling.strict'], 'once for each pull');
			await stop();
			pull();
			answer = undefined;
			await play(program);
			assert.deepStrictEqual([messages.length, built.length, playing()], [2, 1, 'run Pulling.strict'], 'closed, it starts with the old one');
			await stop();
			pull();
			[answer, code] = ['Build Strict and start', 3];
			await play(program);
			assert.deepStrictEqual([messages.length, built.length, playing()], [4, 2, undefined], 'a failed build starts nothing');
			assert.match(messages[3], /^Not started, the pulled Strict could not be built/);
		} finally {
			Object.assign(vscode.window, { showErrorMessage });
			Object.assign(vscode.tasks, { executeTask });
			await settings.update('root', undefined, vscode.ConfigurationTarget.Workspace);
			await stop();
		}
	});

	test('a saved change of a method is in the running program, Stop ends it', async function () {
		if (process.env.STRICT_RUN === 'vm') {
			this.skip(); // the older VM keeps the program as it started
		}
		const written = path.join(path.dirname(folder), 'lively.txt');
		write('Lively/Livelier.strict', 'has number', 'Word Text', '\t"first" + number');
		const program = write('Lively/Lively.strict', 'Run', '\tfor Range(0, 600)',
			'\t\tFile("lively.txt").Append(Livelier(1).Word + " ")', '\t\tProcess.Wait(0.05)');
		const text = () => fs.existsSync(written) ? fs.readFileSync(written, 'utf8') : '';
		try {
			await play(program);
			await until('The start', () => text().includes('first1 '), playing);
			const document = await open('Lively/Livelier.strict');
			await vscode.window.activeTextEditor!.edit((edit) => edit.replace(new vscode.Range(2, 2, 2, 7), 'second'));
			await document.save();
			await until('The change', () => text().includes('second1 '), () => text().slice(-100));
			assert.strictEqual(playing(), 'run Lively.strict', 'the same program goes on');
		} finally {
			await stop();
		}
		const end = text();
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.strictEqual(text(), end);
	});

	test('Play saves changed helper files, on a helper it asks which of several programs to start', async () => {
		const settings = vscode.workspace.getConfiguration('files', { languageId: 'strict' });
		await settings.update('autoSave', 'off', vscode.ConfigurationTarget.Workspace, true);
		write('Several/Amount.strict', 'has number', 'Doubled Number', '\tAmount(4).Doubled is 8', '\tnumber * 2');
		for (const name of ['Early', 'Late']) {
			write(`Several/${name}.strict`, 'Run', `\tFile("several.txt").Write("${name} " + Amount(4).Doubled)`);
		}
		const written = path.join(path.dirname(folder), 'several.txt');
		const { showQuickPick } = vscode.window;
		const offered: string[] = [];
		Object.assign(vscode.window, { showQuickPick: async (items: vscode.QuickPickItem[]) => {
			offered.push(...items.map((item) => item.label));
			return items[1];
		} });
		try {
			const document = await open('Several/Amount.strict');
			await vscode.window.activeTextEditor!.edit((edit) => {
				edit.replace(new vscode.Range(3, 10, 3, 11), '3');
				edit.replace(new vscode.Range(2, 22, 2, 23), '12');
			});
			assert.ok(document.isDirty);
			await play();
			await until('The run', () => fs.existsSync(written), playing);
			assert.deepStrictEqual([offered, fs.readFileSync(written, 'utf8'), document.isDirty], [['Early.strict', 'Late.strict'], 'Late 12', false]);
			await until('The end', () => playing() === undefined, playing);
		} finally {
			Object.assign(vscode.window, { showQuickPick });
			await settings.update('autoSave', undefined, vscode.ConfigurationTarget.Workspace, true);
		}
	});

	test('Play starts at once and tells about a red test of an edited file while the program runs', async () => {
		write('Reddened/Reddened.strict', 'Run', '\tProcess.Wait(60)');
		const source = ['has number', 'Points Number', '\tRedden(4).Points is 8', '\tnumber * 2'];
		const red = write('Reddened/Redden.strict', ...source);
		await until('The first test', () => fs.existsSync(strictBinaryPath(red.fsPath)), () => fs.readdirSync(folder));
		const { showWarningMessage } = vscode.window;
		const messages: string[] = [];
		Object.assign(vscode.window, { showWarningMessage: async (message: string) => { messages.push(message); return undefined; } });
		try {
			await open('Reddened/Redden.strict');
			await vscode.window.activeTextEditor!.edit((edit) => edit.replace(new vscode.Range(2, 21, 2, 22), '9'));
			await play();
			await until('The message', () => messages.length > 0, failedTests);
			assert.deepStrictEqual(messages, ['Test failed in Redden.strict:3: Expected 9, got 8']);
			assert.strictEqual(playing(), 'run Reddened.strict', 'the program goes on');
			await vscode.window.activeTextEditor!.edit((edit) => edit.replace(new vscode.Range(2, 21, 2, 22), '8'));
			await until('The repair', () => failedTests().length === 0, failedTests);
			assert.strictEqual(playing(), 'run Reddened.strict');
		} finally {
			Object.assign(vscode.window, { showWarningMessage });
			await stop();
		}
	});

	test('Release builds for the chosen platform and opens the folder with its files', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const program = write('Released/Released.strict', 'Run', '\tlogger.Log("released")');
		const { showQuickPick } = vscode.window;
		const { openExternal } = vscode.env;
		const opened: string[] = [];
		Object.assign(vscode.window, { showQuickPick: async (items: vscode.QuickPickItem[]) => items[0] });
		Object.assign(vscode.env, { openExternal: async (uri: vscode.Uri) => { opened.push(uri.fsPath); return true; } });
		try {
			await vscode.commands.executeCommand('strict-vscode-client.release', program);
			await until('The release', () => opened.length > 0, () => vscode.tasks.taskExecutions.map((execution) => execution.task.name));
			assert.strictEqual(path.relative(folder, opened[0]), path.join('Released', 'Release', 'Windows'));
			assert.deepStrictEqual(fs.readdirSync(opened[0]), ['Released.exe']);
			assert.strictEqual(playing(), undefined, 'a build is not a program to stop');
			await until('The tests go on', () => !isHeld(), () => vscode.tasks.taskExecutions.map((execution) => execution.task.name));
		} finally {
			Object.assign(vscode.window, { showQuickPick });
			Object.assign(vscode.env, { openExternal });
		}
	});

	/** Runs body with a copy of the installed strict whose help knows `strict test --last` or not, last answers that command. */
	const withLastTests = async (knows: boolean, last: () => { text: string; code: number }, body: (asked: string[],
		messages: string[], games: childProcess.ChildProcess[]) => Promise<void>) => {
		const root = path.join(folder, '..', 'obj', knows ? 'Later' : 'Earlier');
		const installed = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'))!;
		fs.mkdirSync(root, { recursive: true });
		for (const name of fs.readdirSync(installed).filter((file) => file.endsWith('.strict') || file === compilerFile)) {
			fs.copyFileSync(path.join(installed, name), path.join(root, name));
		}
		const warm = path.join(folder, 'Warm.strict');
		fs.writeFileSync(warm, 'Run\n\tFile("warm.txt").Append("ran")\n');
		// The first program of a new compiler folder translates the base types, that is not what these tests time.
		await new Promise<void>((resolve, reject) => childProcess.execFile(path.join(root, compilerFile), ['build', 'Editing/Warm.strict'],
			{ cwd: path.dirname(folder), windowsHide: true }, (error) => error ? reject(error) : resolve()));
		const { spawn } = childProcess;
		const { showWarningMessage } = vscode.window;
		const asked: string[] = [];
		const messages: string[] = [];
		const games: childProcess.ChildProcess[] = [];
		const answer = (text: string, code: number, options: childProcess.SpawnOptions) => spawn(process.execPath,
			['-e', `console.log(${JSON.stringify(text)}); process.exitCode = ${code}`],
			{ ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } });
		Object.assign(childProcess, { spawn: (file: string, args: string[], options: childProcess.SpawnOptions) => {
			if (!/strict(\.exe)?$/.test(file)) {
				const child = spawn(file, args, options);
				if (file.endsWith('Lasting.exe')) { games.push(child); }
				return child;
			}
			if (args[0] === 'help') {
				return answer(knows ? 'strict test --last    show the red ones' : 'strict test <file>', 0, options);
			}
			if (args[1] === '--last') {
				asked.push(String(options.cwd));
				return answer(last().text, last().code, options);
			}
			return spawn(file, args, options);
		} });
		Object.assign(vscode.window, { showWarningMessage: async (message: string) => { messages.push(message); return undefined; } });
		const settings = vscode.workspace.getConfiguration('strict');
		await settings.update('root', root, vscode.ConfigurationTarget.Workspace);
		try {
			await body(asked, messages, games);
		} finally {
			Object.assign(childProcess, { spawn });
			Object.assign(vscode.window, { showWarningMessage });
			await settings.update('root', undefined, vscode.ConfigurationTarget.Workspace);
		}
	};

	test('a red test of the last build is marked and told while the game goes on, the mark leaves with the repair', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const game = path.join(folder, 'Lasting');
		const red = path.join(folder, 'Lasted.strict');
		fs.mkdirSync(path.join(game, 'Content'), { recursive: true });
		fs.writeFileSync(path.join(game, 'Lasting.strict'), 'Run\n\tProcess.Wait(30)\n');
		const source = 'has number\nPoints Number\n\tLasted(4).Points is 8\n\tnumber * 2\n';
		fs.writeFileSync(red, source);
		await until('The first test', () => fs.existsSync(strictBinaryPath(red)), () => fs.readdirSync(folder));
		await withLastTests(true, () => ({ code: 1, text:
			'Test failed: Lasted(4).Points is 9 in Points at Editing/Lasted.strict:line 3 (0.1 ms)\n  got: 8\n1 tests failed in ./Editing/Lasted.strict'
		}), async (asked, messages, games) => {
			await vscode.commands.executeCommand('strict-vscode-client.runNative', vscode.Uri.file(game));
			await until('The build', isHeld, () => fs.readdirSync(game));
			fs.writeFileSync(red, source.replace('is 8', 'is 9'));
			await until('The start', () => games.length === 1, () => fs.readdirSync(game));
			await until('The message', () => messages.length > 0, () => asked);
			await until('The mark', () => failedTests().length > 0, failedTests);
			assert.deepStrictEqual(messages, ['Test failed in Lasted.strict:3: Lasted(4).Points is 9, got 8']);
			assert.deepStrictEqual(failedTests().map((failed) => [path.basename(failed.file), failed.line, failed.message]),
				[['Lasted.strict', 2, 'Expected 9, got 8']]);
			assert.deepStrictEqual([games[0].exitCode, isHeld(), asked.length], [null, false, 2], 'the game runs, no other question');
			assert.strictEqual(path.resolve(asked[0]).toLowerCase(), path.dirname(folder).toLowerCase());
			fs.writeFileSync(red, source);
			await until('The repair', () => failedTests().length === 0, failedTests);
			assert.strictEqual(games[0].exitCode, null);
			vscode.tasks.taskExecutions.forEach((execution) => execution.terminate());
			await until('The end of the game', () => games[0].exitCode !== null || games[0].signalCode !== null, () => games[0].pid);
		});
	});

	for (const knows of [true, false]) {
		test(`a native run of a program ${knows ? 'builds, starts it and asks for its tests' : 'with an older strict never asks for tests of the last build'}`,
			async () => {
				const name = knows ? 'LaterRun' : 'EarlierRun';
				fs.writeFileSync(path.join(folder, `${name}.strict`), `Run\n\tFile("${name}.txt").Append("ran")\n`);
				const ended: string[] = [];
				const listener = vscode.tasks.onDidEndTaskProcess((event) => ended.push(`${event.execution.task.name} ${event.exitCode}`));
				await open(`${name}.strict`);
				try {
					await withLastTests(knows, () => ({ code: 0, text: 'All tests of the last build passed' }), async (asked, messages) => {
						await vscode.commands.executeCommand('strict-vscode-client.runNative');
						await until('The run', () => ended.includes(`Run ${name} 0`), () => ({ ended, asked, messages,
							running: vscode.tasks.taskExecutions.map((execution) => execution.task.name) }));
						await new Promise((resolve) => setTimeout(resolve, 500));
						assert.ok(fs.existsSync(path.join(path.dirname(folder), `${name}.txt`)));
						assert.deepStrictEqual(ended, knows ? [`build ${name}.strict 0`, `Run ${name} 0`] : [`Run ${name} 0`]);
						assert.deepStrictEqual([asked.length, messages], [knows ? 1 : 0, []]);
					});
				} finally {
					listener.dispose();
				}
			});
	}

	test('strict builds a game with a red test, it starts, the red test is told once and its mark leaves with the repair', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const game = path.join(folder, 'Scoring');
		const red = path.join(game, 'Score.strict');
		const source = 'has number\nPoints Number\n\tScore(4).Points is 9\n\tnumber * 2\n';
		fs.mkdirSync(path.join(game, 'Content'), { recursive: true });
		fs.writeFileSync(red, source);
		fs.writeFileSync(path.join(game, 'Scoring.strict'),
			'Run\n\tFile("scored.txt").Append("points " + Score(4).Points)\n\tProcess.Wait(30)\n');
		const { spawn } = childProcess;
		let printed = '';
		Object.assign(childProcess, { spawn: (file: string, args: string[], options: childProcess.SpawnOptions) => {
			const child = spawn(file, args, options);
			if (args[0] === 'build') { child.stdout?.on('data', (text) => printed += text); }
			return child;
		} });
		const { showWarningMessage } = vscode.window;
		const messages: string[] = [];
		Object.assign(vscode.window, { showWarningMessage: async (message: string) => { messages.push(message); return undefined; } });
		try {
			await vscode.commands.executeCommand('strict-vscode-client.runNative', vscode.Uri.file(game));
			await until('The start', () => fs.existsSync(path.join(game, 'scored.txt')), () => ({ files: fs.readdirSync(game), messages, printed,
				environment: Object.entries(process.env).filter(([name]) => /^(CI|STRICT)/.test(name)) }));
			await until('The message', () => messages.length > 0, failedTests);
			await until('The mark', () => failedTests().length > 0, () => messages);
			assert.deepStrictEqual(messages, ['Test failed in Score.strict:3: Score(4).Points is 9, got 8']);
			assert.deepStrictEqual(failedTests().map((failed) => [path.basename(failed.file), failed.line, failed.message]),
				[['Score.strict', 2, 'Expected 9, got 8']]);
			assert.deepStrictEqual(problems(await vscode.workspace.openTextDocument(red)).filter((problem) => problem.includes('Points is 9')), []);
			assert.strictEqual(vscode.tasks.taskExecutions.length, 1, 'the game goes on');
			fs.writeFileSync(red, source.replace('is 9', 'is 8'));
			await until('The repair', () => failedTests().length === 0, failedTests);
			assert.strictEqual(messages.length, 1);
		} finally {
			Object.assign(vscode.window, { showWarningMessage });
			Object.assign(childProcess, { spawn });
			await stop();
			await until('The end of the game', () => vscode.tasks.taskExecutions.length === 0, () => vscode.tasks.taskExecutions.length);
			fs.rmSync(red, { force: true });
		}
	});

	test('a file changed on disk keeps its unsaved text and is tested once that is discarded', async () => {
		const settings = vscode.workspace.getConfiguration('files', { languageId: 'strict' });
		await settings.update('autoSave', 'off', vscode.ConfigurationTarget.Workspace, true);
		try {
			const document = await open('Adder.strict');
			await vscode.window.activeTextEditor!.edit((edit) => edit.insert(new vscode.Position(1, 0), 'constant Unsaved = 7\n'));
			const text = document.getText();
			fs.writeFileSync(document.uri.fsPath, adder.replace('is 6', 'is 7'));
			await new Promise((resolve) => setTimeout(resolve, 3000));
			assert.deepStrictEqual([document.isDirty, document.getText(), failedTests()], [true, text, []]);
			await vscode.commands.executeCommand('workbench.action.files.revert');
			await until('The failure', () => failedTests().length > 0, () => problems(document));
			assert.strictEqual(failedTests()[0].line, 2);
			fs.writeFileSync(document.uri.fsPath, adder);
			await until('The repair', () => failedTests().length === 0, failedTests);
		} finally {
			await settings.update('autoSave', undefined, vscode.ConfigurationTarget.Workspace, true);
		}
	});

	test('types using a saved one are tested while its folder is still checked, the next save replaces that check', async () => {
		const names = ['Slower', 'SlowerUser'];
		fs.mkdirSync(path.join(folder, 'Slow'), { recursive: true });
		const [used, user] = names.map((name) => path.join(folder, 'Slow', `${name}.strict`));
		fs.writeFileSync(used, 'has number\nDoubled Number\n\tSlower(4).Doubled is 8\n\tnumber * 2\n');
		fs.writeFileSync(user, 'has number\nUsed Number\n\tSlowerUser(4).Used is 9\n\tSlower(number).Doubled + 1\n');
		await until('The test', () => names.every((name) => fs.existsSync(strictBinaryPath(path.join(folder, 'Slow', `${name}.strict`)))),
			() => fs.readdirSync(path.join(folder, 'Slow')));
		await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(used));
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const spawn = childProcess.spawn;
		const runs: string[] = [];
		let checks = 0;
		Object.assign(childProcess, { spawn: (file: string, args: string[], options: childProcess.SpawnOptions) => {
			if (!/strict(\.exe)?$/.test(file)) {
				return spawn(file, args, options);
			}
			runs.push(`${args[0]} ${path.basename(args[1])}`);
			if (args[0] !== 'check') {
				return spawn(file, args, options);
			}
			checks++;
			const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { ...options,
				env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } });
			child.once('close', () => checks--);
			return child;
		} });
		try {
			fs.appendFileSync(used, 'Tripled Number\n\tSlower(4).Tripled is 12\n\tnumber * 3\n');
			await until('The test of the user', () => runs.includes('test SlowerUser.strict'), () => runs);
			assert.deepStrictEqual(runs.slice(0, 3).sort(), ['check Slow', 'test Slower.strict', 'test SlowerUser.strict']);
			assert.strictEqual(runs[0], 'test Slower.strict');
			fs.appendFileSync(used, 'Plain Number\n\tSlower(4).Plain is 4\n\tnumber\n');
			await until('The next check', () => runs.filter((run) => run === 'check Slow').length === 2, () => runs);
			await new Promise((resolve) => setTimeout(resolve, 500));
			assert.strictEqual(checks, 1);
		} finally {
			Object.assign(childProcess, { spawn });
			fs.rmSync(user);
			fs.rmSync(used);
		}
		await until('The end of the check', () => checks === 0, () => checks);
	});

	test('a file saved while strict is replaced is tested with the new one', async () => {
		const root = path.join(folder, '..', 'obj', 'Compiler');
		const installed = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'))!;
		fs.mkdirSync(root, { recursive: true });
		for (const name of fs.readdirSync(installed).filter((file) => file.endsWith('.strict') || file === compilerFile)) {
			fs.copyFileSync(path.join(installed, name), path.join(root, name));
		}
		const compiler = path.join(root, compilerFile);
		const settings = vscode.workspace.getConfiguration('strict');
		await settings.update('root', root, vscode.ConfigurationTarget.Workspace);
		try {
			const document = await open('Adder.strict');
			await new Promise((resolve) => setTimeout(resolve, 4000));
			fs.renameSync(compiler, `${compiler}.old`);
			fs.writeFileSync(document.uri.fsPath, adder.replace('is 6', 'is 7'));
			await new Promise((resolve) => setTimeout(resolve, 3000));
			assert.deepStrictEqual([problems(document), failedTests()], [[], []], 'nothing is wrong with the file');
			fs.copyFileSync(`${compiler}.old`, compiler);
			fs.utimesSync(compiler, new Date(), new Date());
			await until('The test with the new strict', () => failedTests().length > 0, () => problems(document));
			assert.strictEqual(failedTests()[0].message, 'Expected 7, got 6');
			fs.writeFileSync(document.uri.fsPath, adder);
			await until('The repair', () => failedTests().length === 0, failedTests);
		} finally {
			await settings.update('root', undefined, vscode.ConfigurationTarget.Workspace);
		}
	});

	test('values that took too long are not traced again when the file is shown again, only after it changed', async () => {
		const [used, user] = ['Traced', 'TracedUser'].map((name) => path.join(folder, `${name}.strict`));
		const source = 'has number\nUsed Number\n\tTracedUser(4).Used is 9\n\tTraced(number).Doubled + 1\n';
		const usedSource = 'has number\nDoubled Number\n\tTraced(4).Doubled is 8\n\tnumber * 2\n';
		const spawn = childProcess.spawn;
		const runs: string[] = [];
		Object.assign(childProcess, { spawn: (file: string, args: string[], options: childProcess.SpawnOptions) => {
			if (!/strict(\.exe)?$/.test(file) || !args[1]?.endsWith('TracedUser.strict')) {
				return spawn(file, args, options);
			}
			runs.push(args.includes('values') ? 'values' : 'test');
			return !args.includes('values') ? spawn(file, args, options) : spawn(process.execPath,
				['-e', 'console.log("Timed out after 20 s")'], { ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } });
		} });
		const showAgain = async () => {
			await open('Adder.strict');
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(user));
			await new Promise((resolve) => setTimeout(resolve, 1500));
		};
		const count = (kind: string) => runs.filter((run) => run === kind).length;
		try {
			fs.writeFileSync(used, usedSource);
			fs.writeFileSync(user, source);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(user));
			await until('The values', () => count('values') > 0, () => runs);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			const [tests, values] = [count('test'), count('values')];
			fs.writeFileSync(used, `${usedSource}Tripled Number\n\tTraced(4).Tripled is 12\n\tnumber * 3\n`);
			await until('The next test', () => count('test') > tests, () => runs);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await showAgain();
			assert.strictEqual(count('values'), values, runs.join(' '));
			fs.writeFileSync(user, source + 'Plain Number\n\tTracedUser(4).Plain is 4\n\tnumber\n');
			await until('The test of the change', () => count('test') > tests + 1, () => runs);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await showAgain();
			await until('The values after a change of the file', () => count('values') > values, () => runs);
		} finally {
			Object.assign(childProcess, { spawn });
			fs.rmSync(user);
			fs.rmSync(used);
		}
	});

	test('values of the file in front come after each save, a new trace ends the older one', async () => {
		const file = path.join(folder, 'Saved.strict');
		const source = 'has number\nDoubled Number\n\tSaved(4).Doubled is 8\n\tnumber * 2\n';
		const spawn = childProcess.spawn;
		let traces = 0;
		let open = 0;
		Object.assign(childProcess, { spawn: (program: string, args: string[], options: childProcess.SpawnOptions) => {
			if (!/strict(\.exe)?$/.test(program) || !args[1]?.endsWith('Saved.strict') || !args.includes('values')) {
				return spawn(program, args, options);
			}
			traces++;
			open++;
			const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { ...options,
				env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } });
			child.once('exit', () => open--);
			return child;
		} });
		try {
			fs.writeFileSync(file, source);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
			await until('The values', () => traces === 1, () => traces);
			fs.writeFileSync(file, source.replace(/4|8/g, (digit) => digit === '4' ? '5' : '10'));
			await until('The values after a save', () => traces === 2, () => traces);
			fs.writeFileSync(file, source);
			await until('The values after another save', () => traces === 3, () => traces);
			await until('The end of the older traces', () => open === 1, () => open);
		} finally {
			Object.assign(childProcess, { spawn });
			fs.rmSync(file);
		}
		await until('The end of the trace', () => open === 0, () => open);
	});

	test('saves replace a check for 5 s only, then it finishes and the next one follows', async () => {
		const file = path.join(folder, 'Often', 'Often.strict');
		const source = 'has number\nDoubled Number\n\tOften(4).Doubled is 8\n\tnumber * 2\n';
		const spawn = childProcess.spawn;
		let started = 0;
		let finished = 0;
		let replaced = 0;
		Object.assign(childProcess, { spawn: (program: string, args: string[], options: childProcess.SpawnOptions) => {
			if (!/strict(\.exe)?$/.test(program) || args[0] !== 'check' || !args[1].endsWith('Often')) {
				return spawn(program, args, options);
			}
			started++;
			const child = spawn(process.execPath, ['-e', 'setTimeout(() => console.log("Validation issues: 0"), 2500)'], { ...options,
				env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } });
			child.once('exit', (code) => code === 0 ? finished++ : replaced++);
			return child;
		} });
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, source);
			await until('The first check', () => started > 0, () => started);
			let saves = 0;
			const saving = setInterval(() => fs.writeFileSync(file, `${source}Counted Number\n\tOften(${++saves}).Counted is ${saves}\n\tnumber\n`), 700);
			try {
				await until('A finished check while saving', () => finished > 0, () => [started, finished]);
				assert.ok(replaced > 0, `the first ones are replaced, ${started} started`);
				await until('The check of the latest saves', () => finished > 1, () => [started, finished]);
			} finally {
				clearInterval(saving);
			}
		} finally {
			Object.assign(childProcess, { spawn });
			fs.rmSync(file, { force: true });
		}
	});

	test('types using a deleted one of another folder fail', async () => {
		for (const name of ['Lent', 'Lender']) {
			fs.mkdirSync(path.join(folder, name), { recursive: true });
		}
		const lent = path.join(folder, 'Lent', 'Lent.strict');
		fs.writeFileSync(lent, 'has number\nDoubled Number\n\tLent(4).Doubled is 8\n\tnumber * 2\n');
		const lender = vscode.Uri.file(path.join(folder, 'Lender', 'Lender.strict'));
		fs.writeFileSync(lender.fsPath, 'has number\nLending Number\n\tLender(4).Lending is 9\n\tLent(number).Doubled + 1\n');
		await until('The test', () => fs.existsSync(strictBinaryPath(lender.fsPath)), () => fs.readdirSync(path.join(folder, 'Lender')));
		await new Promise((resolve) => setTimeout(resolve, 1000));
		fs.rmSync(lent);
		const errors = () => vscode.languages.getDiagnostics(lender).map((problem) => problem.message);
		await until('The error', () => errors().length > 0, errors);
		assert.match(errors().join('\n'), /Lent/);
		fs.rmSync(lender.fsPath);
		await until('The end of the error', () => errors().length === 0, errors);
	});

	test('a type of the project beside completes, opens, shows errors on their line and runs', async () => {
		const works = 'has number\nOwed Number\n\tDebt(2).Owed is 4\n\tLoan(number).Doubled\n';
		fs.writeFileSync(path.join(folder, 'Debt.strict'), works.replace('Doubled', 'Tripled'));
		const document = await open('Debt.strict');
		await until('The error', () => problems(document).length > 0, () => problems(document));
		assert.match(problems(document).join('\n'), /^4 MethodNotFound: .*Tripled/);
		const complete = async (character: number) => (await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(3, character))).items
			.map((item) => typeof item.label === 'string' ? item.label : item.label.label);
		assert.ok((await complete(3)).includes('Loan'));
		assert.ok((await complete('\tLoan(number).'.length)).includes('Doubled'));
		const change = new vscode.WorkspaceEdit();
		change.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), works);
		assert.ok(await vscode.workspace.applyEdit(change));
		await until('The repair', () => problems(document).length === 0, () => problems(document));
		const found = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeDefinitionProvider', document.uri,
			new vscode.Position(3, 16));
		assert.deepStrictEqual(found.map((target) => [path.basename(target.uri.fsPath), target.range.start.line]), [['Loan.strict', 1]]);
		const runner = path.join(folder, 'Lending.strict'), written = path.join(path.dirname(folder), 'lent.txt');
		fs.writeFileSync(runner, 'Run\n\tFile("lent.txt").Append("lent " + Loan(4).Doubled)\n');
		await open('Lending.strict');
		await vscode.commands.executeCommand('strict-vscode-client.runFile');
		await until('The run', () => fs.existsSync(written), () => fs.readdirSync(folder));
		assert.match(fs.readFileSync(written, 'utf8'), /lent 8/);
	});

	test('hover shows the type, go to definition opens it', async () => {
		fs.writeFileSync(path.join(folder, 'Usage.strict'), 'has adder\nFour Number\n\tUsage(Adder(2)).Four is 4\n\tadder.Twice\n' +
			'More(times Number) Number\n\tUsage(Adder(2)).More(2) is 4\n\tadder.number * times\n');
		const document = await open('Usage.strict');
		const twice = new vscode.Position(3, 9);
		const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri, twice);
		const textOf = (shown: vscode.Hover[]) => shown.flatMap((hover) => hover.contents).map((content) =>
			typeof content === 'string' ? content : content.value).join('\n');
		assert.match(textOf(hovers), /Twice Number/);
		const header = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', document.uri,
			new vscode.Position(4, 6));
		assert.match(textOf(header), /times Number/, 'a parameter in its own header');
		const found = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>('vscode.executeDefinitionProvider',
			document.uri, twice);
		assert.deepStrictEqual(found.map((target) => 'targetUri' in target ? [path.basename(target.targetUri.fsPath), target.targetRange.start.line]
			: [path.basename(target.uri.fsPath), target.range.start.line]), [['Adder.strict', 1]]);
	});

	test('working day on a large file: open, type fast, complete, definition beside, rename, format, run, test, save with fault', async () => {
		const constants = Array.from({ length: 40 }, (_, index) =>
			`constant Layer${index} = ${index === 0 ? '1' : `Layer${index - 1} + 1`}`);
		const methods = Array.from({ length: 12 }, (_, index) => [
			`Compute${index}(offset Number) Number`,
			`\tLargeScene(2).Compute${index}(3) is ${2 + 3 + index + 1}`,
			`\tnumber + offset + Layer${index}`
		].join('\n'));
		const largeText = [
			'has number',
			...constants,
			...methods,
			'Summary(scale Number) Number',
			'\tLargeScene(2).Summary(3) is 12',
			'\tpart = Loan(number).Doubled',
			'\tmutable total = 0',
			'\tfor Range(0, 3)',
			'\t\ttotal = total + value',
			'\tpart * scale + total - 3'
		].join('\n') + '\n';
		const allLines = largeText.split('\n');
		const largePath = path.join(folder, 'LargeScene.strict');
		fs.writeFileSync(largePath, largeText);
		const measure = async <T>(label: string, action: () => Thenable<T> | Promise<T>): Promise<{ value: T; ms: number }> => {
			const started = performance.now();
			const value = await action();
			const ms = performance.now() - started;
			console.log(`working-day ${label}: ${ms.toFixed(1)} ms`);
			return { value, ms };
		};
		const { value: document } = await measure('open large file', () => open('LargeScene.strict'));
		const summaryLine = allLines.indexOf('Summary(scale Number) Number');
		const partLine = summaryLine + 2;
		const exprLine = summaryLine + 6;
		// Warm up once, then measure fast typing providers (median must stay below 200 ms)
		await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', document.uri);
		const tokenTimes: number[] = [];
		const hintTimes: number[] = [];
		for (let step = 0; step < 3; step++) {
			const insertAt = new vscode.Position(exprLine, document.lineAt(exprLine).text.length);
			await vscode.window.activeTextEditor!.edit((edit) => edit.insert(insertAt, ' + 0'));
			const { ms: tokensMs } = await measure(`type[${step}] semanticTokens`, () =>
				vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', document.uri));
			const { ms: hintsMs } = await measure(`type[${step}] inlayHints`, () =>
				vscode.commands.executeCommand('vscode.executeInlayHintProvider', document.uri,
					new vscode.Range(Math.max(0, summaryLine - 30), 0, document.lineCount - 1, 0)));
			tokenTimes.push(tokensMs);
			hintTimes.push(hintsMs);
		}
		const median = (values: number[]) => [...values].sort((first, second) => first - second)[Math.floor(values.length / 2)];
		assert.ok(median(tokenTimes) < 200, `semanticTokens median while typing took ${median(tokenTimes).toFixed(1)} ms (> 200 ms)`);
		assert.ok(median(hintTimes) < 200, `inlayHints median while typing took ${median(hintTimes).toFixed(1)} ms (> 200 ms)`);
		// Restore expression line
		await vscode.window.activeTextEditor!.edit((edit) =>
			edit.replace(document.lineAt(exprLine).range, '\tpart * scale + total - 3'));
		const completeTimes: number[] = [];
		let completions!: vscode.CompletionList;
		for (let step = 0; step < 3; step++) {
			const measured = await measure(`complete[${step}] beside member`, () =>
				vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', document.uri,
					new vscode.Position(partLine, '\tpart = Loan(number).'.length)));
			completions = measured.value;
			completeTimes.push(measured.ms);
		}
		assert.ok(median(completeTimes) < 200, `completion median took ${median(completeTimes).toFixed(1)} ms (> 200 ms)`);
		assert.ok(completions.items.some((item) => (typeof item.label === 'string' ? item.label : item.label.label) === 'Doubled'));
		const { value: definitions } = await measure('definition in project beside', () =>
			vscode.commands.executeCommand<vscode.Location[]>('vscode.executeDefinitionProvider', document.uri,
				new vscode.Position(partLine, '\tpart = Loan(number).Dou'.length)));
		assert.deepStrictEqual(definitions.map((target) => [path.basename(target.uri.fsPath), target.range.start.line]),
			[['Loan.strict', 1]]);
		const { value: renameEdit } = await measure('rename local in large file', () =>
			vscode.commands.executeCommand<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', document.uri,
				new vscode.Position(partLine, 2), 'portion'));
		assert.ok(renameEdit && await vscode.workspace.applyEdit(renameEdit));
		assert.strictEqual(document.lineAt(partLine).text, '\tportion = Loan(number).Doubled');
		assert.strictEqual(document.lineAt(exprLine).text, '\tportion * scale + total - 3');
		// Format unsaved edit without saving first
		await vscode.window.activeTextEditor!.edit((edit) =>
			edit.replace(document.lineAt(exprLine).range, '\tportion*scale+total-3'));
		const { value: formatEdits } = await measure('format unsaved large file', () =>
			vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', document.uri,
				{ tabSize: 4, insertSpaces: false }));
		assert.ok(formatEdits && formatEdits.length > 0);
		const formatChange = new vscode.WorkspaceEdit();
		formatChange.set(document.uri, formatEdits);
		assert.ok(await vscode.workspace.applyEdit(formatChange));
		assert.strictEqual(document.lineAt(exprLine).text, '\tportion * scale + total - 3');
		await document.save();
		await measure('test large file green', () => until('LargeScene tests', () =>
			fs.existsSync(strictBinaryPath(largePath)) && failedTests().length === 0 &&
			problems(document).length === 0, () => ({ failed: failedTests(), problems: problems(document) })));
		// Save with a fault, read the error, jump to it, then repair
		await vscode.window.activeTextEditor!.edit((edit) =>
			edit.replace(document.lineAt(exprLine).range, '\tportion * missingScale + total - 3'));
		await document.save();
		await measure('save with fault -> diagnostic', () =>
			until('Fault diagnostic', () => problems(document).length > 0, () => problems(document)));
		const fault = vscode.languages.getDiagnostics(document.uri)[0];
		assert.strictEqual(fault.range.start.line, exprLine);
		assert.match(fault.message, /missingScale/);
		await vscode.window.showTextDocument(document, { selection: fault.range });
		assert.strictEqual(vscode.window.activeTextEditor!.selection.start.line, exprLine);
		await vscode.window.activeTextEditor!.edit((edit) =>
			edit.replace(document.lineAt(exprLine).range, '\tportion * scale + total - 3'));
		await document.save();
		await until('Fault cleared', () => problems(document).length === 0 && failedTests().length === 0,
			() => ({ failed: failedTests(), problems: problems(document) }));
		const runner = path.join(folder, 'LargeRun.strict');
		const ranFile = path.join(path.dirname(folder), 'large-ran.txt');
		fs.writeFileSync(runner, 'Run\n\tFile("large-ran.txt").Append("ok " + LargeScene(2).Summary(3))\n');
		await open('LargeRun.strict');
		let taskExit: number | undefined;
		const ended = vscode.tasks.onDidEndTaskProcess((event) => {
			if (event.execution.task.definition.type === 'strict') {
				taskExit = event.exitCode;
			}
		});
		try {
			await measure('run program', async () => {
				await vscode.commands.executeCommand('strict-vscode-client.runFile');
				await until('Program run', () => fs.existsSync(ranFile), () => ({
					workspace: fs.readdirSync(path.dirname(folder)),
					folder: fs.readdirSync(folder),
					active: vscode.window.activeTextEditor?.document.fileName,
					taskExit,
					running: vscode.tasks.taskExecutions.map((execution) => execution.task.name)
				}));
			});
		} finally {
			ended.dispose();
		}
		assert.match(fs.readFileSync(ranFile, 'utf8'), /ok 12/);
		fs.rmSync(runner, { force: true });
		fs.rmSync(largePath, { force: true });
	});
});
