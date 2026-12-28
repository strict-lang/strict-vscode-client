import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** When a `strict` this extension started ran, ended is missing while it runs. */
export type Client = { started: number; ended?: number };
/** A running process, created in ms since 1970, isServer for `strict serve`. */
export type Listed = { id: number; parent: number; created: number; isServer?: boolean };
type Server = { stamp: string; text: string; id: number };

/** Clocks of processes and of this one differ by less. */
const clockMs = 20;
/** An aborted run keeps its server busy until its test ended, longer ones keep their server. */
const busyMs = 2000;
const clients = new Map<number, Client>();
const folders = new Set<string>();

/** Remembers a started strict (with its process id) for stopOwnServers, returns what to call once it ended. */
export function rememberClient(id: number, file: string, started = Date.now()): () => void {
	const client: Client = { started };
	clients.set(id, client);
	folders.add(path.join(path.dirname(file), 'obj'));
	return () => client.ended = Date.now();
}

/** The servers started by one of clients: `strict` starts cmd, which starts the server and waits for it, so the parent of cmd
 * is a client that was running then. Others got that process id before or after it. */
export function ownServers(servers: number[], processes: Listed[], known: Map<number, Client>): number[] {
	const byId = new Map(processes.map((process) => [process.id, process]));
	return servers.filter((id) => {
		const starter = byId.get(byId.get(id)?.parent ?? 0);
		const client = known.get(starter?.parent ?? 0);
		return starter !== undefined && client !== undefined && starter.created >= client.started - clockMs &&
			starter.created <= (client.ended ?? Infinity) + clockMs;
	});
}

/** Ends the strict servers this extension started that serve nobody now, they would wait 8 hours for the next request. Servers
 * of terminals and agents stay, `strict stop` ends those too. Only on Windows, elsewhere a server does not know who started it. */
export async function stopOwnServers(): Promise<void> {
	if (process.platform !== 'win32' || clients.size === 0) {
		return;
	}
	const servers = (await Promise.all([...folders].map(serversIn))).flat();
	const own = servers.length > 0 ? ownServers(servers.map((server) => server.id), await listProcesses(), clients) : [];
	let left = servers.filter((server) => own.includes(server.id));
	for (const end = Date.now() + busyMs; left.length > 0; await new Promise((resolve) => setTimeout(resolve, 100))) {
		left = left.filter((server) => !stopIdle(server));
		if (Date.now() >= end) {
			return;
		}
	}
}

/** The servers in folder (obj of Strict): `strict.server<slot>` holds port and process id of each. */
export async function serversIn(folder: string): Promise<Server[]> {
	const names = await fs.promises.readdir(folder).catch(() => []);
	return names.filter((name) => name.startsWith('strict.server')).flatMap((name) => {
		const stamp = path.join(folder, name);
		const text = readText(stamp);
		const id = Number(text.split(/\r?\n/)[1]);
		return id > 0 ? [{ stamp, text, id }] : [];
	});
}

/** Takes `strict.free<slot>` like a request does, false when another one has it. Without its stamp the server ends within 5 s. */
function stopIdle(server: Server): boolean {
	const free = server.stamp.replace(/strict\.server([^\\/]*)$/, 'strict.free$1');
	const taken = `${free}.stop`;
	if (readText(server.stamp) !== server.text) {
		return true;
	}
	try {
		fs.renameSync(free, taken);
	} catch {
		return false;
	}
	if (readText(server.stamp) === server.text) {
		fs.rmSync(server.stamp, { force: true });
		fs.rmSync(taken, { force: true });
	} else {
		fs.renameSync(taken, free);
	}
	return true;
}

export function listProcesses(): Promise<Listed[]> {
	const command = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine | ' +
		'Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) ' +
		'$(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()) ' +
		'$([int]($_.Name -like \'strict*\' -and $_.CommandLine -match \' serve( [0-9a-z]+)? *$\'))" }';
	return new Promise((resolve) => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', command],
		{ windowsHide: true }, (_error, text) => resolve(text.split(/\r?\n/).filter(Boolean).map((line) => {
			const [id, parent, created, serves] = line.split(' ').map(Number);
			return { id, parent, created, isServer: serves === 1 };
		}))));
}

function readText(file: string): string {
	try {
		return fs.readFileSync(file, 'utf8');
	} catch {
		return '';
	}
}
