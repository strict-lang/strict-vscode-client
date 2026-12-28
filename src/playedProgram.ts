import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { runStrict, stopTree } from './nativeCompiler';
import { compilerFile } from './paths';
import { Listed, listProcesses, serversIn } from './strictServers';

/** A strict server working for the client connected from port. */
type Working = { id: number; claim: string };

/** The first strict whose `strict run` starts the program in its own process, before that a server ran it. */
const newVm = '2026-12-28 00:29';
/** Images of refused programs hold only notes. */
const refusedBytes = 1000000;
const imageLookMs = 500;
let version: { key: string; text: Promise<string> } | undefined;

/** Whether `strict run` on source may use a strict server, which keeps what it compiled: the new VM only links there, the program
 * and its window end with their own process. The older VM runs a program inside the server, where it outlives its client, so
 * that one starts without: for an older strict, STRICT_RUN=vm and a program the new VM refused the last time. */
export async function runsBesideServer(root: string, source: string): Promise<boolean> {
	if (process.platform !== 'win32' || process.env.STRICT_RUN === 'vm' || isRefused(source)) {
		return false;
	}
	const key = `${root}:${fs.statSync(path.join(root, compilerFile), { throwIfNoEntry: false })?.mtimeMs}`;
	if (version?.key !== key) {
		version = { key, text: runStrict(root, ['version']).then((run) => run.output) };
	}
	return hasNewVm(await version.text);
}

/** Whether the strict that printed version, `1.0 2026-12-28 09:22`, runs programs on the new VM. */
export function hasNewVm(version: string): boolean {
	const built = /^\S+ (\d{4}-\d\d-\d\d \d\d:\d\d)\s*$/m.exec(version)?.[1];
	return built !== undefined && built >= newVm;
}

/** What the new VM made of source, beside it. */
function imageOf(source: string): string {
	return path.join(path.dirname(source), 'obj', `${path.basename(source, '.strict')}.steps`);
}

function isRefused(source: string): boolean {
	try {
		const image = imageOf(source);
		return fs.statSync(image).size < refusedBytes && fs.readFileSync(image, 'utf8').includes('\n\nrefused ');
	} catch {
		return false;
	}
}

/** `strict run` on source in the process id. Refuses the new VM source after an edit, the older one runs it inside the server
 * this time: that server is looked for as long as the program runs and ended with it. */
export class PlayedProgram {
	private readonly started = Date.now();
	private readonly timer: ReturnType<typeof setInterval>;
	private server: Promise<Working | undefined> | undefined;

	constructor(private readonly id: number, private readonly root: string, private readonly source: string) {
		this.timer = setInterval(() => this.look(), imageLookMs);
		this.timer.unref();
	}
	private look(): void {
		if (!this.server && isRefused(this.source)) {
			const found = workingServer(this.id, path.join(this.root, 'obj'));
			this.server = found;
			// The client may still be between the refused image and its second request.
			void found.then((server) => { if (!server && this.server === found) { this.server = undefined; } });
		}
	}

	/** Ends the program with all it started, a server it started stays for the next one. */
	public async stop(): Promise<void> {
		this.look();
		await this.server;
		await stopBesideServers(this.id, this.started, path.join(this.root, 'obj'));
		await this.ended();
	}

	/** Its process is gone: ends the server that still runs its program. */
	public async ended(): Promise<void> {
		clearInterval(this.timer);
		const server = await this.server;
		if (server && fs.existsSync(server.claim)) {
			await stopTree(server.id);
		}
	}
}

/** The server the client id is connected to: `strict.free<slot>.<port of the client>` is there while it works for it. */
async function workingServer(id: number, folder: string): Promise<Working | undefined> {
	const [servers, connected] = await Promise.all([serversIn(folder), run('netstat', ['-ano', '-p', 'TCP'])]);
	for (const [own, port] of connections(connected, id)) {
		const server = servers.find(({ text }) => Number(text.split(/\r?\n/)[0]) === port);
		if (server) {
			return { id: server.id, claim: `${server.stamp.replace(/strict\.server([^\\/]*)$/, 'strict.free$1')}.${own}` };
		}
	}
	return undefined;
}

/** Own and other port of the local connections of process id in what `netstat -ano` printed. */
export function connections(printed: string, id: number): Array<[number, number]> {
	return printed.split(/\r?\n/).flatMap((line) => {
		const [, own, other, process] = /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+127\.0\.0\.1:(\d+)\s.*\s(\d+)\s*$/.exec(line) ?? [];
		return Number(process) === id ? [[Number(own), Number(other)] as [number, number]] : [];
	});
}

/** Like stopTree, but strict servers that id started go on: only when one is younger than id the processes have to be listed. */
async function stopBesideServers(id: number, started: number, folder: string): Promise<void> {
	const isYounger = (stamp: string) => (fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= started - startMs;
	if (!(await serversIn(folder)).some(({ stamp }) => isYounger(stamp))) {
		return stopTree(id);
	}
	await run('taskkill', ['/pid', String(id), '/f']);
	const left = startedBy(id, started - startMs, await listProcesses());
	if (left.length > 0) {
		await run('taskkill', [...left.flatMap((process) => ['/pid', String(process)]), '/f']);
	}
}

/** VS Code reports a process this long after its start at most. */
const startMs = 5000;

/** What id and its processes started since then, without strict servers and the processes around these. */
export function startedBy(id: number, since: number, processes: Listed[]): number[] {
	const children = (parent: number, from: number): number[] => processes.filter((child) =>
		child.parent === parent && child.id !== parent && child.created >= from).flatMap((child) => {
		const below = children(child.id, child.created);
		return child.isServer || processes.some((other) => other.isServer && other.parent === child.id) ? [] : [child.id, ...below];
	});
	return children(id, since);
}

function run(file: string, args: string[]): Promise<string> {
	return new Promise((resolve) => execFile(file, args, { windowsHide: true, maxBuffer: 1e8 }, (_error, text) => resolve(text)));
}
