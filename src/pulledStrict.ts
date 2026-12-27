import * as fs from 'fs';
import * as path from 'path';
import { runProcess, runStrict } from './nativeCompiler';

/** What the log of git calls changes that came from outside, the same as HoldCheck in Strict. */
const incoming = /^(?:pull|merge|rebase|reset|checkout|clone|commit \(merge\))/;
const logEntry = /^HEAD@\{(\d+)\} (\S+) (.*)$/;
const minuteMs = 60000;
/** What strict.exe is built from, see CodegenStamp in Strict. */
const sources = [':(glob)*.strict', ...['strict', 'mlir', 'js', 'html', 'metal'].map((type) => `Compiler/*.${type}`),
	...['Bytecode', 'Expressions', 'Runtime', 'Validators', 'Math', 'Binary', 'Compression', 'Regex', 'Json', 'Networking',
		'NeuralNetworks'].map((folder) => `${folder}/*.strict`), '*.c', '*.h'];

/** When the strict that printed version was built, `1.0 2026-12-27 18:03` in local time: the end of that minute. */
export function builtMs(version: string): number | undefined {
	const [, day, minute] = /^\S+ (\d{4}-\d\d-\d\d) (\d\d:\d\d)\s*$/m.exec(version) ?? [];
	return day ? new Date(`${day}T${minute}:00`).getTime() + minuteMs - 1 : undefined;
}

/** The last pull in log (`git log -g`, newest first) after built and the commit the strict of built was made from (undefined
 * when the log starts later), undefined without a pull after it. */
export function pullAfter(log: string, built: number): { pull: string; before?: string } | undefined {
	const entries = log.split(/\r?\n/).flatMap((line) => {
		const [, seconds, commit, action] = logEntry.exec(line) ?? [];
		return commit ? [{ ms: Number(seconds) * 1000, commit, action }] : [];
	});
	const pull = entries.find((entry) => entry.ms > built && incoming.test(entry.action));
	return pull && { pull: `${pull.ms} ${pull.commit}`, before: entries.find((entry) => entry.ms <= built)?.commit };
}

/** The pull that brought sources newer than the strict in root, which `strict build` there replaces then. Undefined when it is
 * as new as them, root is no Strict repository, and for who works on Strict itself: with changed sources, an own commit that is
 * not pushed or while an install holds it `strict build` keeps the strict that is there. */
export async function pullWithoutBuild(root: string): Promise<string | undefined> {
	if (!fs.existsSync(path.join(root, '.git')) || !fs.existsSync(path.join(root, 'Compiler', 'Strict.strict'))) {
		return undefined;
	}
	const git = async (...args: string[]) => {
		const run = await runProcess('git', args, root);
		return run.exitCode === 0 ? run.output.trim() : undefined;
	};
	const [version, log] = await Promise.all([runStrict(root, ['version']),
		git('log', '-g', '--date=unix', '--format=%gd %H %gs', '-1000', 'HEAD')]);
	const built = builtMs(version.output);
	const found = built !== undefined && log ? pullAfter(log, built) : undefined;
	if (!found || isHeld(root)) {
		return undefined;
	}
	const [changed, edited, pushed] = await Promise.all([
		found.before ? git('diff', '--name-only', found.before, 'HEAD', '--', ...sources) : 'all',
		git('status', '--porcelain', '--', ...sources), git('branch', '-r', '--contains', 'HEAD')]);
	return changed !== '' && edited === '' && pushed ? found.pull : undefined;
}

/** `obj/Strict.hold` starts with the id of the process that keeps strict from being replaced. */
function isHeld(root: string): boolean {
	try {
		const id = parseInt(fs.readFileSync(path.join(root, 'obj', 'Strict.hold'), 'utf8'), 10);
		return id > 0 && process.kill(id, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}
