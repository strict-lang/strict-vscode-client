// Runs all tests in VS Code itself without opening a window: bun run test:vscode
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { delay, openEditor } from './headless';

async function main(): Promise<number> {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-vscode-'));
	try {
		const editor = await openEditor(folder, path.join('obj', 'vscode-data'), path.join('out', 'test', 'suite', 'index'));
		const code = await Promise.race([editor.exited, delay(300000).then(() => 'no end after 5 minutes')]);
		console.log(editor.output.join('\n'));
		await editor.close();
		console.log(`VS Code tests ended with ${code}`);
		return code === 0 ? 0 : 1;
	} finally {
		fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

void main().then((code) => process.exit(code), (error) => {
	console.error(error);
	process.exit(1);
});
