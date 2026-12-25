import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runStrict } from './nativeCompiler';
import { strictPath } from './paths';
import { withoutTexts } from './scrunchDiscover';
import { parseType } from './strictIndex';

let formatCounter = 0;

/** Leading whitespace as one tab per unit columns it reaches (tab stops every unit columns, half a level rounds down, so a
 * stray space before a member stays none), without trailing whitespace. */
export function withTabs(text: string, unit = 4): string {
	const indent = /^[\t ]*/.exec(text)![0];
	const columns = [...indent].reduce((column, character) => character === '\t' ? (Math.floor(column / unit) + 1) * unit
		: column + 1, 0);
	return '\t'.repeat(Math.ceil(columns / unit - 0.5)) + text.slice(indent.length).trimEnd();
}

/** Spaces per level of a file indented with spaces: its smallest space indentation from 2 on, else 4. */
export function indentUnit(lines: string[]): number {
	const spaces = lines.map((line) => /^ +(?=\S)/.exec(line)?.[0].length ?? 0).filter((count) => count >= 2);
	return spaces.length > 0 ? Math.min(...spaces) : 4;
}

// Range formatting and unparsable files receive whitespace changes only.
/** Lines first to last with tabs, without trailing whitespace, blank lines in methods or blank lines at the end of the
 * file (a final line break stays), whole files go through `strict format` afterwards (it drops space indentation). */
export function formatted(source: string, first = 0, last = Number.MAX_SAFE_INTEGER): string {
	const lines = source.split(/\r?\n/);
	const unit = indentUnit(lines);
	const indices = [...lines.keys()];
	const lastText = indices.filter((index) => lines[index].trim()).pop() ?? -1;
	const inMethods = new Set(parseType('', source).methods.flatMap((method) => indices.slice(method.line + 1, method.endLine + 1)));
	const isRemoved = (index: number) => !lines[index].trim() && (inMethods.has(index) || index > lastText) &&
		!(index === lines.length - 1 && lines[index] === '');
	return lines.flatMap((text, index) => index < first || index > last ? [text] : isRemoved(index) ? []
		: [text.trim() ? withTabs(text, unit) : '']).join(lineEnding(source));
}

/** What `strict format` printed without the line break ending the print, in the line endings of source, nothing when it
 * changed more than whitespace and balanced additions, lost a non-empty line, or lost/unbalanced a bracket. */
export function printed(output: string, source: string): string | undefined {
	const text = output.replace(/\r?\n$/, '').split(/\r?\n/).join(lineEnding(source));
	const tokens = (code: string) => code.replace(/[\s()]/g, '');
	if (tokens(text) !== tokens(source)) {
		return undefined;
	}
	if (nonEmptyLines(text) < nonEmptyLines(source)) {
		return undefined;
	}
	const srcBrackets = countBrackets(source);
	const outBrackets = countBrackets(text);
	if (outBrackets.open < srcBrackets.open || outBrackets.close < srcBrackets.close || outBrackets.open !== outBrackets.close) {
		return undefined;
	}
	return text;
}

function nonEmptyLines(code: string): number {
	return code.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function countBrackets(code: string): { open: number; close: number } {
	let open = 0;
	let close = 0;
	for (const character of withoutTexts(code)) {
		if (character === '(') {
			open++;
		} else if (character === ')') {
			close++;
		}
	}
	return { open, close };
}

/** Formats source with tabs, then `strict format`. Because `strict format` reads from disk and ignores stdin, unsaved or
 * modified text is written to a temporary file removed right after; falls back to whitespace-only formatting if Strict fails
 * or changes more than whitespace and brackets. */
export async function canonicalFormat(root: string | undefined, folder: string, fileName: string, source: string,
	onDisk: boolean): Promise<string> {
	const text = formatted(source);
	if (!root) {
		return text;
	}
	if (onDisk && text === source) {
		const run = await runStrict(root, ['format', strictPath(folder, fileName)], { cwd: folder });
		return (run.exitCode === 0 && printed(run.output, text)) || text;
	}
	const temporary = path.join(os.tmpdir(), `strict-format-${process.pid}-${++formatCounter}.strict`);
	try {
		await fs.promises.writeFile(temporary, text, 'utf8');
		const run = await runStrict(root, ['format', temporary.split(path.sep).join('/')], { cwd: folder });
		return (run.exitCode === 0 && printed(run.output, text)) || text;
	} catch {
		return text;
	} finally {
		await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
	}
}

function lineEnding(source: string): string {
	return source.includes('\r\n') ? '\r\n' : '\n';
}
