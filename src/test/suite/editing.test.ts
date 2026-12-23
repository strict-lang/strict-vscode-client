import * as assert from 'assert';
import * as fs from 'fs';
import os = require('os');
import * as path from 'path';
import * as vscode from 'vscode';

const adder = 'has number\nTwice Number\n\tAdder(3).Twice is 6\n\tnumber * 2\n';

suite('editing with the installed strict', function () {
	this.timeout(60000);
	let folder: string;
	let failedTests: () => Array<{ file: string; line: number; message: string }>;
	let isHeld: () => boolean;
	suiteSetup(async () => {
		folder = path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'Editing');
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, 'Adder.strict'), adder);
		fs.writeFileSync(path.join(folder, 'Greeting.strict'), 'Run\n\tlogger.Log("Hi")\n');
		const extension = await vscode.extensions.getExtension('strict-lang.strict-language')!.activate();
		({ failedTests, isHeld } = extension);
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

	test('F5 on a game builds it while tests wait, then starts its exe in its folder', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		const game = path.join(folder, 'Playing');
		fs.mkdirSync(path.join(game, 'Content'), { recursive: true });
		fs.writeFileSync(path.join(game, 'Playing.strict'), 'Run\n\tFile("played.txt").Append("played")\n');
		await vscode.commands.executeCommand('strict-vscode-client.runFile', vscode.Uri.file(game));
		await until('The build', isHeld, () => fs.readdirSync(game));
		await until('The start', () => fs.existsSync(path.join(game, 'played.txt')), () => fs.readdirSync(game));
		assert.ok(fs.existsSync(path.join(game, 'Playing.exe')));
		assert.ok(!isHeld(), 'tests run again while the game runs');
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
});
