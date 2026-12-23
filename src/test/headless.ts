// VS Code without a window: its server, extension host included, below normal priority, shown by a headless Chrome or Edge.
import { ChildProcess, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { format } from 'util';
import { startProcess } from '../nativeCompiler';

const release = `server-${process.platform}-${process.arch}-web`;
const downloads = path.resolve('obj', 'vscode-server');
const server = path.join(downloads, `vscode-${release}`);
const browsers = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
const settings = `{ "telemetry.telemetryLevel": "off", "workbench.startupEditor": "none", "chat.disableAIFeatures": true,
	"extensions.autoUpdate": false, "update.mode": "none", "workbench.secondarySideBar.defaultVisibility": "hidden" }`;

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type Editor = {
	/** Process of the server, the extension host and everything it starts are its children. */
	pid: number;
	/** What the extension host and the tests printed. */
	output: string[];
	/** Exit code of the tests. */
	exited: Promise<number>;
	send(method: string, params?: object): Promise<any>;
	evaluate(expression: string): Promise<any>;
	close(): Promise<void>;
};

/** Downloads the server of the newest VS Code into obj once, delete obj/vscode-server to get a newer one. */
async function install(): Promise<void> {
	if (fs.existsSync(server)) {
		return;
	}
	fs.mkdirSync(downloads, { recursive: true });
	const archive = path.join(downloads, 'download');
	const response = await fetch(`https://update.code.visualstudio.com/latest/${release}/stable`);
	if (!response.ok) {
		throw new Error(`VS Code server: ${response.status} ${response.statusText}`);
	}
	fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
	const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar';
	execFileSync(tar, ['-xf', archive, '-C', downloads], { windowsHide: true });
	fs.rmSync(archive);
}

/** Opens folder with this extension, keeping state in data, and runs tests (a file in out) in it when given. */
export async function openEditor(folder: string, data: string, tests?: string, moreSettings = {},
	environment: Record<string, string> = {}): Promise<Editor> {
	await install();
	const browser = browsers.find((file) => file && fs.existsSync(file));
	if (!browser) {
		throw new Error('Chrome or Edge not found, set CHROME_PATH');
	}
	const machine = path.join(data, 'data', 'Machine');
	fs.mkdirSync(machine, { recursive: true });
	fs.writeFileSync(path.join(machine, 'settings.json'), JSON.stringify({ ...JSON.parse(settings), ...moreSettings }));
	const children: ChildProcess[] = [];
	const start = (file: string, args: string[], ready: RegExp) => new Promise<string>((resolve, reject) => {
		const child = startProcess(file, args, process.cwd(), environment);
		children.push(child);
		let printed = '';
		const read = (text: Buffer) => {
			printed = (printed + text).slice(-10000);
			const found = ready.exec(printed);
			if (found) { resolve(found[1]); }
		};
		child.stdout!.on('data', read);
		child.stderr!.on('data', read);
		child.on('error', reject).on('close', (code) => reject(new Error(`${file} ended with ${code}\n${printed}`)));
	});
	const kill = () => children.filter((child) => child.exitCode === null && child.pid).forEach((child) => {
		try {
			if (process.platform === 'win32') {
				execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
			} else {
				process.kill(-child.pid!);
			}
		} catch {
			// it ended meanwhile
		}
	});
	try {
		const [port, tools] = await Promise.all([
			start(path.join(server, process.platform === 'win32' ? 'node.exe' : 'node'), [path.join(server, 'out', 'server-main.js'),
				'--host', '127.0.0.1', '--port', '0', '--without-connection-token', '--accept-server-license-terms',
				'--disable-workspace-trust', '--enable-smoke-test-driver', '--telemetry-level', 'off', '--server-data-dir', path.resolve(data),
				'--reconnection-grace-time', '2'], /available at http:\/\/[^:]+:(\d+)/),
			start(browser, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-gpu', '--window-size=1600,1200',
				'--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
				`--user-data-dir=${path.resolve(data, 'browser')}`, '--remote-debugging-port=0', 'about:blank'],
			/DevTools listening on ws:\/\/[^:]+:(\d+)/)]);
		return await connect(folder, port, tools, tests, { pid: children[0].pid!, kill });
	} catch (error) {
		kill();
		throw error;
	}
}

async function connect(folder: string, port: string, tools: string, tests: string | undefined,
	processes: { pid: number; kill: () => void }): Promise<Editor> {
	const pages = await (await fetch(`http://127.0.0.1:${tools}/json`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
	const socket = new WebSocket(pages.find((page) => page.type === 'page')!.webSocketDebuggerUrl);
	await new Promise((resolve) => socket.onopen = resolve);
	const waiting = new Map<number, (result: any) => void>();
	const output: string[] = [];
	let id = 0;
	let exit: (code: number) => void;
	const exited = new Promise<number>((resolve) => exit = resolve);
	const send = (method: string, params: object = {}) => new Promise<any>((resolve) => {
		waiting.set(++id, resolve);
		socket.send(JSON.stringify({ id, method, params }));
	});
	socket.onmessage = (event) => {
		const message = JSON.parse(String(event.data));
		if (message.id) {
			waiting.get(message.id)?.(message.result ?? message.error);
			waiting.delete(message.id);
		} else if (message.method === 'Runtime.consoleAPICalled') {
			const printed = message.params.args.map((value: { value?: unknown; description?: string }) => value.value ?? value.description);
			output.push(format(...printed.slice(/^%c *INFO/.test(printed[0]) && printed.length > 2 ? 2 : 0)));
		} else if (message.method === 'Runtime.bindingCalled') {
			exit(Number(message.params.payload));
		}
	};
	await send('Runtime.enable');
	await send('Page.enable');
	// Values are traced only while the window is in front.
	await send('Emulation.setFocusEmulationEnabled', { enabled: true });
	await send('Runtime.addBinding', { name: 'testsExited' });
	await send('Page.addScriptToEvaluateOnNewDocument', {
		source: 'window.codeAutomationExit = (code) => testsExited(String(code)); window.codeAutomationLog = () => {};' });
	const slashes = (file: string) => path.resolve(file).replace(/\\/g, '/').replace(/^\/?/, '/');
	const remote = (file: string) => `vscode-remote://127.0.0.1:${port}${slashes(file)}`;
	const payload = [['extensionDevelopmentPath', remote('.')], ...tests ? [['extensionTestsPath', remote(tests)]] : []];
	await send('Page.navigate', { url: `http://127.0.0.1:${port}/?folder=${encodeURIComponent(slashes(folder))}&payload=${
		encodeURIComponent(JSON.stringify(payload))}` });
	return {
		pid: processes.pid, output, exited, send,
		evaluate: async (expression) =>
			(await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value,
		// Leaving the page first lets the extension host end like after closing the window.
		close: async () => {
			// An unsaved file asks before leaving, nobody answers that here.
			await Promise.race([send('Page.navigate', { url: 'about:blank' }), delay(1000)]);
			await delay(500);
			socket.close();
			processes.kill();
		}
	};
}
