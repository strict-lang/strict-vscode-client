import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { polishDiagnostic } from '../../diagnostics';
import { excludedFolders, normalizeFsPath } from '../../paths';

suite('Extension Test Suite', () => {
	test('extension contributes strict language', async function () {
		this.timeout(20000);
		const extension = vscode.extensions.getExtension('strict-lang.strict-language');
		assert.ok(extension, 'strict-lang.strict-language extension should be present');
		await (await extension!.activate()).ready;
		const languages = await vscode.languages.getLanguages();
		assert.ok(languages.includes('strict'));
	});

	test('strict files save while typing so SCrunch tests them', () =>
		assert.strictEqual(vscode.workspace.getConfiguration('files', { languageId: 'strict' }).get('autoSave'), 'afterDelay'));

	test('method names complete to Get, not to the own type hiding its constructor', async () => {
		const document = await vscode.workspace.openTextDocument({ language: 'strict', content: 'has number\n' });
		const list = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider',
			document.uri, new vscode.Position(1, 0));
		const labels = list.items.map((item) => typeof item.label === 'string' ? item.label : item.label.label);
		assert.ok(labels.includes('Get'), labels.join(', '));
		assert.ok(!labels.includes('Number'), labels.join(', '));
	});
	test('completion describes only the selected item, building all texts blocked every new word for a second', async function () {
		this.timeout(20000);
		const document = await vscode.workspace.openTextDocument({ language: 'strict', content: 'has number\nTwice Number\n\tconstant a = \n' });
		const complete = async (resolved: number) => (await vscode.commands.executeCommand<vscode.CompletionList>(
			'vscode.executeCompletionItemProvider', document.uri, new vscode.Position(2, 14), undefined, resolved)).items;
		const items = await complete(0);
		assert.ok(items.length > 100, String(items.length));
		assert.strictEqual(items.filter((item) => item.documentation).length, 0);
		const described = (await complete(items.length)).find((item) => (typeof item.label === 'string' ? item.label : item.label.label) === 'Number');
		assert.match((described?.documentation as vscode.MarkdownString).value, /Number\.strict/);
	});
	test('a finding on a line that unsaved text no longer has is shown on the last one', async () => {
		const document = await vscode.workspace.openTextDocument({ language: 'strict', content: 'has number\nTwice Number' });
		const finding = new vscode.Diagnostic(new vscode.Range(7, 0, 7, 5), 'times');
		finding.code = 'UnusedMethodParameter';
		const shown = polishDiagnostic(finding, document.uri).range;
		assert.deepStrictEqual([shown.start.line, shown.start.character, shown.end.line, shown.end.character], [1, 0, 1, 12]);
		const unusedMember = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 10), 'number, capitalize it when other types use it');
		unusedMember.code = 'UnusedMemberMustBeRemoved';
		const memberRange = polishDiagnostic(unusedMember, document.uri).range;
		assert.deepStrictEqual([memberRange.start.line, memberRange.start.character, memberRange.end.line, memberRange.end.character],
			[0, 4, 0, 10]);
	});

	test('a search leaves out the folders git ignores, whatever their capitals are', async () => {
		const root = path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'Searched');
		for (const name of ['Data/Deep/Copy.strict', 'Kept/Data/Used.strict', 'Kept/obj/Built.strict']) {
			fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), 'has number\n');
		}
		const find = async (ignored: string[]) => (await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*.strict'),
			new vscode.RelativePattern(root, excludedFolders(['obj'], root, new Set(ignored.map((name) => normalizeFsPath(path.join(root, name))))))))
			.map((uri) => path.basename(uri.fsPath)).sort();
		assert.deepStrictEqual(await find([]), ['Copy.strict', 'Used.strict']);
		assert.deepStrictEqual(await find(['Data']), ['Used.strict']);
		fs.rmSync(root, { recursive: true });
	});

	test('folder action and current-file command run normal tasks without a debugger', async function () {
		this.timeout(60000);
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		assert.ok(root, 'smoke test workspace is required');
		const folder = path.join(root!, 'Sample'), file = path.join(folder, 'Sample.strict');
		fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, 'Run Number\n\t0\n');
		const document = await vscode.workspace.openTextDocument(file);
		await vscode.window.showTextDocument(document);
		for (const uri of [vscode.Uri.file(folder), undefined]) {
			let listener: vscode.Disposable | undefined;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			const done = new Promise<void>((resolve, reject) => {
				timeout = setTimeout(() => reject(new Error('Run task did not finish')), 30000);
				listener = vscode.tasks.onDidEndTaskProcess((event) => {
					if (event.execution.task.name === 'run Sample.strict') {
						if (event.exitCode === 0) { resolve(); } else { reject(new Error(`Run exited ${event.exitCode}`)); }
					}
				});
			});
			try { await Promise.all([done, vscode.commands.executeCommand('strict-vscode-client.runFile', uri)]); }
			finally { listener?.dispose(); if (timeout) { clearTimeout(timeout); } }
		}
		assert.strictEqual(vscode.debug.activeDebugSession, undefined);
	});

});
