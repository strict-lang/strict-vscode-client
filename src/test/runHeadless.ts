// Runs all tests in VS Code itself without opening a window, in parts at the same time: bun run test:vscode
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProcess, runStrict } from '../nativeCompiler';
import { compilerFile } from '../paths';
import { delay, openEditor } from './headless';

const parts = 4;

/** A project beside the workspace, Strict finds the types of its repository. */
async function createNeighbour(folder: string): Promise<void> {
	fs.mkdirSync(path.join(folder, 'Loans'), { recursive: true });
	fs.writeFileSync(path.join(folder, 'Loans', 'Loan.strict'), 'has number\nDoubled Number\n\tLoan(4).Doubled is 8\n\tnumber * 2\n');
	for (const args of [['init', '-q'], ['add', '.']]) {
		const run = await runProcess('git', args, folder);
		if (run.exitCode !== 0) {
			throw new Error(run.output);
		}
	}
}

/** Ends the servers of each strict the tests copied into folder, they would keep their memory for hours. */
async function stopCopies(folder: string): Promise<void> {
	const copies = path.join(folder, 'obj');
	const roots = fs.existsSync(copies) ? fs.readdirSync(copies).map((name) => path.join(copies, name)) : [];
	await Promise.all(roots.filter((root) => fs.existsSync(path.join(root, compilerFile))).map((root) => runStrict(root, ['stop'])));
}

async function runPart(part: number): Promise<boolean> {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-vscode-'));
	const workspace = path.join(folder, 'Workspace');
	try {
		fs.mkdirSync(workspace);
		await createNeighbour(path.join(folder, 'Neighbour'));
		const editor = await openEditor(workspace, path.join('obj', `vscode-data${part}`), path.join('out', 'test', 'suite', 'index'), {},
			{ STRICT_TEST_PART: `${part}/${parts}`, STRICT_SLOT: `vscode${process.pid}-${part}` });
		const code = await Promise.race([editor.exited, delay(300000).then(() => 'no end after 5 minutes')]);
		console.log(editor.output.join('\n'));
		await editor.close();
		console.log(`VS Code tests of part ${part + 1} ended with ${code}`);
		return code === 0;
	} finally {
		await stopCopies(workspace);
		try {
			fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch (error) {
			console.log(`An idle strict server started there still uses ${folder}: ${error}`);
		}
	}
}

void Promise.all(Array.from({ length: parts }, (_, part) => runPart(part))).then((passed) => process.exit(passed.every(Boolean) ? 0 : 1), (error) => {
	console.error(error);
	process.exit(1);
});
