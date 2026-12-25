import * as fs from 'fs';
import * as path from 'path';
import { normalizeFsPath } from './paths';
import { closingBracket, discoverStrictTests, textCharacter, typeNameFromPath, withoutTexts } from './scrunchDiscover';
export { closingBracket } from './scrunchDiscover';

/** `value` is the default of a parameter without a written type, `type` is only known for literals and constructors then. */
export type StrictParameter = { name: string; type: string; optional: boolean; value?: string };
export type StrictMember = { name: string; type: string; line: number; text: string; lines?: string[] };
export type StrictMethod = { name: string; header: string; line: number; endLine: number; parameters: StrictParameter[];
	returns: string; tests: string[]; implementation: string[] };
/** `beside` is the folder of the project next to the own ones a type comes from. */
export type StrictType = { name: string; file: string; members: StrictMember[]; methods: StrictMethod[]; beside?: string };
/** A value of `type` (`element` for lists), or the type itself when `isType`, like `Vector2` in `Vector2.One`. */
export type Resolved = { type: StrictType; element?: string; isType?: boolean };
export type Entry = { owner: StrictType; name: string; method?: StrictMethod; member?: StrictMember };
/** `loops` are the iterables of the `for` loops around a line (innermost last), the loops without `in` set `value`. */
export type Local = { keyword: string; expression: string; loops: string[]; part?: number };
/** `part` is the position of the name in `for width, height in sizes`, naming the parts of each element. */
export type Declared = { keyword: string; name: string; expression: string; part?: number };
export type Scope = { types: StrictType[]; own: StrictType; method?: StrictMethod;
	locals: Map<string, Local>; loops: string[]; resolvedLocals?: Map<Local, Resolved | undefined>;
	narrowings?: Map<string, string> };

const memberLine = /^(has|constant|mutable) (\S+)(?: (.*))?$/;
/** Lines looked back for the start of a statement, longer ones are tables. */
const longestStatement = 60;
const skippedFolders = new Set(['node_modules', 'bin', 'obj', 'out']);
export const keywords = new Set(['and', 'constant', 'else', 'for', 'from', 'if', 'in', 'is', 'mutable', 'not', 'or',
	'return', 'then', 'to', 'with', 'xor']);
/** The types each result of visibleFrom was ordered from, the next file orders those again. */
const visibleOf = new WeakMap<StrictType[], StrictType[]>();
/** What typesKnownTo made its types of, other files order all as before instead of anew after every key. */
const knownOf = new WeakMap<StrictType[], { own: StrictType; stored: StrictType; all: StrictType[] }>();
const visibleCache = new WeakMap<StrictType[], Map<string, StrictType[]>>();
const entriesCache = new WeakMap<StrictType, Entry[]>();
const lentCache = new WeakMap<StrictType[], Map<StrictMember, StrictType | undefined>>();
const beingLent = new Set<StrictMember>();
const resolvedMemberCache = new WeakMap<StrictType[], Map<StrictMember, Resolved | undefined>>();
const resolvingMembers = new Set<StrictMember>();
const folderCache = new WeakMap<StrictType, string[]>();
const membersCache = new WeakMap<StrictType[], Map<StrictType, Entry[]>>();
const namedCache = new WeakMap<StrictType[], Map<string, StrictType>>();

export function parseType(file: string, text: string): StrictType {
	const source = text.replace(/^﻿/, '');
	const lines = source.split(/\r?\n/);
	const name = typeNameFromPath(file);
	const members: StrictMember[] = [];
	for (let line = 0; line < lines.length; line++) {
		const match = memberLine.exec(lines[line]);
		if (!match) {
			continue;
		}
		let endLine = line;
		if (lines[line].startsWith('constant ') && lines[line].trimEnd().endsWith('"""')) {
			while (endLine + 1 < lines.length && lines[endLine + 1].startsWith('\t')) {
				endLine++;
				const trimmed = lines[endLine].trimEnd();
				if (trimmed.endsWith('"""') && !trimmed.endsWith('+ """')) {
					break;
				}
			}
		} else {
			let balance = bracketBalance(lines[line]);
			while (balance > 0 && endLine + 1 < lines.length) {
				const next = lines[endLine + 1];
				if (next.trim() && !/^[\t )]/.test(next)) {
					break;
				}
				balance += bracketBalance(next);
				endLine++;
			}
		}
		const memberLines = endLine > line ? lines.slice(line, endLine + 1) : undefined;
		const slash = match[2].lastIndexOf('/');
		const memberName = slash >= 0 ? match[2].slice(slash + 1) : match[2];
		const memberType = slash >= 0 ? match[2] : declaredType(memberName, match[3] ?? '', name, members, memberLines);
		members.push({ name: memberName, type: memberType, line, text: lines[line], ...memberLines ? { lines: memberLines } : {} });
		line = endLine;
	}
	const methods = discoverStrictTests(source).filter((method) => !/^[()[\]]/.test(method.header)).map((method): StrictMethod => {
		let endLine = method.lineNumber;
		while (endLine + 1 < lines.length && /^(\s|$)/.test(lines[endLine + 1])) {
			endLine++;
		}
		const header = lines[method.lineNumber];
		const methodName = /^[^\s(]+/.exec(header)?.[0] ?? header;
		let rest = header.slice(methodName.length);
		let parameters: string[] = [];
		if (rest.startsWith('(')) {
			const close = closingBracket(rest);
			parameters = splitArguments(rest.slice(1, close));
			rest = rest.slice(close + 1);
		}
		const tests = method.tests.map((test) => test.expression);
		const returns = rest.replace(/(?:\s+(?:slow|native|exact))+\s*$/, '').replace(/\s+with\s+.+$/, '').trim();
		return {
			name: methodName, header, line: method.lineNumber, endLine, returns: returns.startsWith('=') ? '' : returns,
			parameters: parameters.map((parameter) => {
				const [parameterName, ...typeAndDefault] = parameter.replace(/^mutable\s+/, '').split(' ');
				const typeText = typeAndDefault.join(' ');
				const type = declaredType(parameterName, typeText, name, members);
				return { name: parameterName, type, optional: typeText.includes('= '), ...typeText.startsWith('= ') ? { value: typeText.slice(2) } : {} };
			}),
			tests, implementation: lines.slice(method.lineNumber + 1, endLine + 1).filter((line) => line.trim()).slice(tests.length)
		};
	});
	return { name, file, members, methods };
}

/** The type written at the start of text, `List(List(Number))` in `List(List(Number)) = 5`, or `Number or Text`. */
function explicitType(text: string): string | undefined {
	const name = /^[A-Z][\w/]*/.exec(text)?.[0];
	if (!name) {
		return undefined;
	}
	const first = text[name.length] === '(' ? text.slice(0, name.length + closingBracket(text.slice(name.length)) + 1) : name;
	const orMatch = /^ or (.+)$/.exec(text.slice(first.length));
	const second = orMatch ? explicitType(orMatch[1]) : undefined;
	return second ? `${first} or ${second}` : first;
}

function declaredType(name: string, rest: string, own: string, members: StrictMember[], memberLines?: string[]): string {
	const explicit = explicitType(rest);
	const value = /^= (.+)$/.exec(rest)?.[1];
	if (!explicit && memberLines && memberLines.length > 1 && value?.startsWith('(')) {
		const firstItem = memberLines.slice(1).map((line) => line.trim().replace(/,$/, '')).find((line) => line && line !== ')');
		const element = firstItem ? valueType(firstItem, members) : '';
		return element ? `List(${element})` : 'List';
	}
	return explicit ?? (value !== undefined ? valueType(value, members) : name === 'other' ? own :
		name[0].toUpperCase() + name.slice(1));
}

function bracketBalance(text: string): number {
	let balance = 0;
	for (const character of withoutTexts(text)) {
		balance += character === '(' ? 1 : character === ')' ? -1 : 0;
	}
	return balance;
}

export function valueType(value: string, members: StrictMember[]): string {
	const stripped = value.replace(/\s+with\s+.+$/, '').trim();
	const generic = /^(List|Dictionary|Mutable)\((.+)\)$/.exec(stripped);
	if (generic && splitArguments(generic[2]).every((part) => explicitType(part) === part)) {
		return stripped;
	}
	return /^-?\d/.test(stripped) ? 'Number' : stripped.startsWith('"') ? 'Text' : stripped.startsWith('(') ? 'List' :
		/^(true|false)$/.test(stripped) ? 'Boolean' : /^([A-Z]\w*)\(/.exec(stripped)?.[1] ??
		members.find((member) => member.name === stripped)?.type ?? '';
}

export function splitArguments(text: string): string[] {
	const code = withoutTexts(text);
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < code.length; index++) {
		depth += code[index] === '(' ? 1 : code[index] === ')' ? -1 : 0;
		if (code[index] === ',' && depth === 0) {
			parts.push(text.slice(start, index));
			start = index + 1;
		}
	}
	parts.push(text.slice(start));
	return parts.map((part) => part.trim()).filter(Boolean);
}

/** `Numbers` and `List(Number)` are lists of Number, `Mutable(Number)` is used as a Number, `Frozen/Level` the type in that
 * package, `Number or Error` / `Context or None` resolves to its value type, `Boolean or Text` to Any. */
export function typeNamed(typeText: string, types: StrictType[]): Resolved | undefined {
	const generic = /^([\w/]+)\((.+)\)$/.exec(typeText);
	if (!generic && typeText.includes(' or ')) {
		const parts = typeText.split(' or ').map((part) => part.trim()).filter(Boolean);
		const values = parts.filter((part) => part !== 'Error' && part !== 'None');
		if (values.length === 1) {
			return typeNamed(values[0], types);
		}
		return typeNamed('Any', types) ?? (values[0] ? typeNamed(values[0], types) : undefined);
	}
	const base = (generic?.[1] ?? typeText).replace(/^.*\//, '');
	if ((base === 'Mutable' || base === 'Slow') && generic) {
		return typeNamed(generic[2], types);
	}
	const named = firstNamed(types);
	const written = generic?.[1] ?? typeText;
	const type = written.length > base.length ? packaged(written, base, types) ?? named.get(base) : named.get(base);
	if (type) {
		return { type, element: generic?.[2] };
	}
	const single = base.endsWith('s') ? named.get(base.slice(0, -1)) : undefined;
	const list = named.get('List');
	return single && list ? { type: list, element: single.name } : undefined;
}

function packaged(written: string, name: string, types: StrictType[]): StrictType | undefined {
	const ending = `/${written}.strict`.toLowerCase();
	return types.find((type) => type.name === name && `/${type.file}`.replace(/\\/g, '/').toLowerCase().endsWith(ending));
}

/** The packages written before a type ending before, `Games/Frozen/` in `Games/Frozen/Level`, else empty. */
export function packageBefore(before: string): string {
	return /(?<![\w/.])(?:[A-Z]\w*\/)+$/.exec(before)?.[0] ?? '';
}

/** The first type of each name, built once for the same array because typeNamed asks thousands of times per file. */
function firstNamed(types: StrictType[]): Map<string, StrictType> {
	let named = namedCache.get(types);
	if (!named) {
		named = new Map();
		for (const type of types) {
			if (!named.has(type.name)) {
				named.set(type.name, type);
			}
		}
		namedCache.set(types, named);
	}
	return named;
}

/** own as it is in the editor first, then the others of all visible from it. Unchanged types reuse visibleFrom so all
 * WeakMap caches (firstNamed, membersCache, resolvedMemberCache) stay warm across files and keystrokes. */
export function typesKnownTo(own: StrictType, all: StrictType[]): StrictType[] {
	const visible = visibleFrom(own.file, all);
	const file = normalizeFsPath(own.file);
	const stored = visible.find((type) => type.name === own.name && normalizeFsPath(type.file) === file);
	if (stored && sameTypeShape(stored, own)) {
		return visible;
	}
	const known = [own, ...visible.filter((type) => type !== stored)];
	if (stored) {
		knownOf.set(known, { own, stored, all });
	}
	return known;
}

function sameTypeShape(first: StrictType, second: StrictType): boolean {
	if (first.members.length !== second.members.length || first.methods.length !== second.methods.length) {
		return false;
	}
	for (let index = 0; index < first.members.length; index++) {
		const a = first.members[index], b = second.members[index];
		if (a.line !== b.line || a.text !== b.text || a.lines?.length !== b.lines?.length ||
			a.lines && a.lines.some((line, at) => line !== b.lines![at])) {
			return false;
		}
	}
	for (let index = 0; index < first.methods.length; index++) {
		const a = first.methods[index], b = second.methods[index];
		if (a.line !== b.line || a.endLine !== b.endLine || a.header !== b.header || a.tests.length !== b.tests.length) {
			return false;
		}
	}
	return true;
}

function folderParts(type: StrictType): string[] {
	const parts = folderCache.get(type) ?? normalizeFsPath(path.dirname(type.file)).split('/');
	folderCache.set(type, parts);
	return parts;
}

/** Types in the order Strict finds them from file: its own package, then outward through each parent package, so typeNamed
 * takes the namesake nearest to file. Types of projects beside come last, unless file is in the same one. */
export function visibleFrom(file: string, all: StrictType[]): StrictType[] {
	const types = visibleOf.get(all) ?? all;
	const folder = normalizeFsPath(path.dirname(file));
	const cache = visibleCache.get(types) ?? new Map<string, StrictType[]>();
	visibleCache.set(types, cache);
	const known = cache.has(folder) ? undefined : knownOf.get(types);
	if (known) {
		const visible = visibleFrom(file, known.all).map((type) => type === known.stored ? known.own : type);
		visibleOf.set(visible, types);
		cache.set(folder, visible);
	}
	if (!cache.has(folder)) {
		const parts = folder.split('/');
		const ranked = types.map((type) => {
			const other = folderParts(type);
			const index = parts.findIndex((part, partIndex) => part !== other[partIndex]);
			const isBeside = type.beside !== undefined && !`${folder}/`.startsWith(`${normalizeFsPath(type.beside)}/`);
			return { type, isBeside, shared: index < 0 ? parts.length : index, depth: other.length };
		});
		// A child package comes after the own one, Strict searches the direct types of a package before its children.
		const visible = ranked.sort((first, second) => Number(first.isBeside) - Number(second.isBeside) ||
			second.shared - first.shared || first.depth - second.depth)
			.map((candidate) => candidate.type);
		visibleOf.set(visible, types);
		cache.set(folder, visible);
	}
	return cache.get(folder)!;
}

/** A declaration on this line: `name = expression` (a let), `constant` or `mutable`, or `for name in`. */
export function localOf(line: string): Declared | undefined {
	const declared = /^\t*(constant|mutable|for) (\w+) (?:= ?|in )(.+)$/.exec(line);
	if (declared) {
		return { keyword: declared[1], name: declared[2], expression: declared[3] };
	}
	const assigned = /^\t*(\w+) = ?(.+)$/.exec(line);
	return assigned ? { keyword: 'let', name: assigned[1], expression: assigned[2] } : undefined;
}

/** The names declared on this line, `for y, x in Height, Width` has two. */
export function localsOf(line: string): Declared[] {
	const loop = /^\t*for (\w+(?:, \w+)+) in (.+)$/.exec(line);
	const local = loop ? undefined : localOf(line);
	const iterables = loop ? splitArguments(loop[2]) : [];
	return !loop ? local ? [local] : [] : loop[1].split(', ').map((name, index) => iterables.length > 1
		? { keyword: 'for', name, expression: iterables[index] ?? '' } : { keyword: 'for', name, expression: loop[2], part: index });
}

/** The first line of the statement line belongs to, several lines are one while a bracket is open. */
export function statementStart(lines: string[], line: number): number {
	let first = line;
	while (first > 0 && line - first < longestStatement && /^[\t )]/.test(lines[first])) {
		first--;
	}
	let start = first;
	for (let index = first, open = 0; index < line; index++) {
		open += bracketBalance(lines[index]);
		if (open <= 0) {
			open = 0;
			start = index + 1;
		}
	}
	return start;
}

/** The statement up to character of line as one line. */
export function statementBefore(lines: string[], line: number, character: number): string {
	const text = (lines[line] ?? '').slice(0, character);
	const start = statementStart(lines, line);
	return start === line ? text : joined([...lines.slice(start, line), text]);
}

function joined(lines: string[]): string {
	return lines.reduce((all, line) => all + (/^\s*[.)]/.test(line) || all.endsWith('(') ? '' : ' ') + line.trim());
}

/** localOf when the line introduces that name. A later `name =` assigns a mutable, member, parameter or `logger`. */
export function introducedLocal(line: string, scope: Scope): Declared | undefined {
	const local = localOf(line);
	const known = local?.keyword === 'let' && (scope.locals.has(local.name) || local.name === 'value' || local.name === 'index' ||
		local.name === 'logger' || scope.own.members.some((member) => member.name === local.name) ||
		scope.method?.parameters.some((parameter) => parameter.name === local.name) === true);
	return local && !known ? local : undefined;
}

/** Names known at line, its own declaration only withLine (hover and hints on it), not inside its initializer. */
export function scopeAt(types: StrictType[], own: StrictType, lines: string[], line: number, withLine = false): Scope {
	const method = own.methods.find((candidate) => candidate.line < line && line <= candidate.endLine);
	const statement = method ? Math.max(statementStart(lines, line), method.line + 1) : line;
	const locals = new Map<string, Local>();
	const loops: Array<{ indent: number; iterable: string }> = [];
	const guards: Array<{ indent: number; name: string; type: string }> = [];
	const iterables = () => loops.map((loop) => loop.iterable);
	const body = method ? statements(lines, method.line + 1, statement, method.endLine) : [];
	body.forEach((text, index) => {
		const indent = /^\t*/.exec(text)![0].length;
		const isLine = index === body.length - 1;
		while (text && loops.length > 0 && loops[loops.length - 1].indent >= indent) {
			loops.pop();
		}
		while (text && guards.length > 0 && guards[guards.length - 1].indent >= indent) {
			guards.pop();
		}
		const known = localsOf(text);
		const introduced = known.length > 1 ? known : introducedLocal(text, { types, own, method, locals, loops: iterables() }) ?? [];
		const added = [introduced].flat();
		// In `for clip, file in Clips, clip.Files` the second one uses the first.
		if (withLine || !isLine || known.length > 1) {
			added.forEach((local) => locals.set(local.name, { keyword: local.keyword, expression: local.expression, loops: iterables(),
				part: local.part }));
		}
		if (added.length === 0 && !isLine && /^\t+for\b/.test(text)) {
			loops.push({ indent, iterable: text.trim().slice(4) });
		}
		const guard = !isLine ? blockGuard(text) : undefined;
		if (guard) {
			guards.push({ indent, ...guard });
		}
	});
	const narrowings = guards.length > 0 ? new Map(guards.map((guard) => [guard.name, guard.type])) : undefined;
	return { types, own, method, locals, loops: iterables(), resolvedLocals: new Map(), narrowings };
}

/** Before-line and with-line scopes for every line in [from, to], scanning each method once instead of per line. */
export function scopesOf(types: StrictType[], own: StrictType, lines: string[], from = 0, to = lines.length - 1):
	Array<{ before: Scope; withLine: Scope }> {
	const count = Math.max(0, to - from + 1);
	const result = new Array<{ before: Scope; withLine: Scope }>(count);
	const empty: Scope = { types, own, locals: new Map(), loops: [] };
	for (let index = 0; index < count; index++) {
		result[index] = { before: empty, withLine: empty };
	}
	for (const method of own.methods) {
		if (method.endLine < from || method.line >= to) {
			continue;
		}
		const resolvedLocals = new Map<Local, Resolved | undefined>();
		let locals = new Map<string, Local>();
		const loops: Array<{ indent: number; iterable: string }> = [];
		const guards: Array<{ indent: number; name: string; type: string }> = [];
		const iterables = () => loops.map((loop) => loop.iterable);
		const limit = Math.min(method.endLine, to);
		for (let start = method.line + 1; start <= limit;) {
			let next = start + 1;
			for (let open = bracketBalance(lines[start]); open > 0 && next <= method.endLine; next++) {
				open += bracketBalance(lines[next]);
			}
			const text = joined(lines.slice(start, next));
			const indent = /^\t*/.exec(text)![0].length;
			while (text && loops.length > 0 && loops[loops.length - 1].indent >= indent) {
				loops.pop();
			}
			while (text && guards.length > 0 && guards[guards.length - 1].indent >= indent) {
				guards.pop();
			}
			const currentLoops = iterables();
			const narrowings = guards.length > 0 ? new Map(guards.map((guard) => [guard.name, guard.type])) : undefined;
			const known = localsOf(text);
			const introduced = known.length > 1 ? known
				: introducedLocal(text, { types, own, method, locals, loops: currentLoops, resolvedLocals }) ?? [];
			const added = [introduced].flat();
			const nextLocals = added.length > 0 ? new Map(locals) : locals;
			if (added.length > 0) {
				added.forEach((local) => nextLocals.set(local.name, { keyword: local.keyword, expression: local.expression,
					loops: currentLoops, part: local.part }));
			}
			const beforeScope: Scope = { types, own, method, locals: known.length > 1 ? nextLocals : locals, loops: currentLoops,
				resolvedLocals, narrowings };
			const withLineScope: Scope = added.length > 0 && known.length <= 1
				? { types, own, method, locals: nextLocals, loops: currentLoops, resolvedLocals, narrowings } : beforeScope;
			const firstLine = Math.max(start, from);
			const lastLine = Math.min(next - 1, to);
			for (let line = firstLine; line <= lastLine; line++) {
				result[line - from] = { before: beforeScope, withLine: withLineScope };
			}
			locals = nextLocals;
			if (added.length === 0 && /^\t+for\b/.test(text)) {
				loops.push({ indent, iterable: text.trim().slice(4) });
			}
			const guard = blockGuard(text);
			if (guard) {
				guards.push({ indent, ...guard });
			}
			start = next;
		}
	}
	return result;
}

/** The statements from first to the one starting at last as one line each. */
function statements(lines: string[], first: number, last: number, end: number): string[] {
	const found: string[] = [];
	for (let start = first; start <= last;) {
		let next = start + 1;
		for (let open = bracketBalance(lines[start]); open > 0 && next <= end; next++) {
			open += bracketBalance(lines[next]);
		}
		found.push(joined(lines.slice(start, next)));
		start = next;
	}
	return found;
}

/** Type of an expression, chain like `vector.Normalize.X`, `"hi".Length`, `numbers(0)` or `(a + b).Floor`. */
export function resolve(chain: string, scope: Scope, depth = 0): Resolved | undefined {
	const expression = chain.trim();
	if (!expression || depth > 20) {
		return undefined;
	}
	const conditional = splitConditional(expression);
	if (conditional) {
		const chosen = resolve(conditional.thenBranch, narrowedScope(scope, `${conditional.condition} then `), depth + 1);
		const isFailed = chosen?.type.name === 'Error' || conditional.condition === `${conditional.thenBranch.trim()} is Error`;
		const isOneOfList = chosen?.element === undefined && conditional.thenBranch.startsWith('(');
		const other = conditional.elseBranch && (!chosen || isFailed || isOneOfList) ? resolve(conditional.elseBranch, scope, depth + 1) : undefined;
		return other && (!isOneOfList || other.type.name === 'List') ? other : chosen;
	}
	for (const words of [['or', 'xor'], ['and']]) {
		const logical = splitTopLevelWords(expression, words);
		if (logical) {
			const parts = logical.parts.map((part) => resolve(part, scope, depth + 1));
			const allNumber = parts.some(Boolean) && parts.every((part) => !part || part.type.name === 'Number');
			return typeNamed(allNumber ? 'Number' : 'Boolean', scope.types);
		}
	}
	if (splitTopLevelWords(expression, ['is not in', 'is in', 'is not', 'is', 'in']) || hasTopLevelComparison(expression)) {
		return typeNamed('Boolean', scope.types);
	}
	const arithmetic = splitTopLevelOperators(expression, ['+', '-']) ??
		splitTopLevelOperators(expression, ['*', '/', '%']) ?? splitTopLevelOperators(expression, ['^']);
	if (arithmetic) {
		let current = resolve(arithmetic.parts[0], scope, depth + 1);
		for (let index = 0; index < arithmetic.operators.length; index++) {
			current = binaryResult(arithmetic.operators[index], current,
				() => resolve(arithmetic.parts[index + 1], scope, depth + 1), scope.types);
		}
		return current;
	}
	const conversion = splitConversion(expression);
	if (conversion) {
		return typeNamed(conversion, scope.types);
	}
	if (/^not\s+/.test(expression)) {
		return typeNamed('Boolean', scope.types);
	}
	if (expression.startsWith('-') && !/^-\d/.test(expression)) {
		return resolve(expression.slice(1), scope, depth + 1);
	}
	const packages = /^(?:[A-Z]\w*\/)+(?=[A-Z])/.exec(expression)?.[0] ?? '';
	const segments = splitChain(expression.slice(packages.length));
	if (segments[0] === 'outer') {
		const type = scope.loops.length === 0 ? typeNamed(called(segments[1] ?? '').name, scope.types)?.type : undefined;
		if (type) {
			return resolve([segments[1], ...segments.slice(2)].join('.'), { ...scope, own: { ...scope.own, methods: [], members: [] },
				method: undefined, locals: new Map() }, depth + 1);
		}
		const outer = { ...scope, loops: scope.loops.slice(0, -1) };
		return resolve(segments.slice(1).join('.') || 'value', outer, depth + 1);
	}
	let current = packages ? packagedFirst(packages, segments[0], scope) : resolveFirst(segments[0], scope, depth);
	for (let index = 1; index < segments.length; index++) {
		const { name, calls } = called(segments[index]);
		let entry = current && calledEntry(membersOf(current, scope.types), name, calls);
		if (!entry && index === 1 && !packages && current && !current.isType && /^[A-Z]\w*$/.test(segments[0])) {
			const namedType = typeNamed(segments[0], scope.types);
			const typeEntry = namedType && calledEntry(membersOf(namedType, scope.types), name, calls);
			if (typeEntry) {
				current = { ...namedType!, isType: true };
				entry = typeEntry;
			}
		}
		current = entry && entryResolved(entry, current!, calls, scope.types, depth);
	}
	return current;
}

/** `name(4)(5)` as its name and what is in each of its brackets. */
export function called(segment: string): { name: string; calls: string[] } {
	const name = /^\w*/.exec(segment)![0];
	const calls: string[] = [];
	for (let rest = segment.slice(name.length); rest.startsWith('(');) {
		const close = closingBracket(rest);
		calls.push(rest.slice(1, close < 0 ? undefined : close));
		rest = close < 0 ? '' : rest.slice(close + 1);
	}
	return { name, calls };
}

/** The member or method called name, of several methods the one taking that many arguments. */
export function calledEntry(entries: Entry[], name: string, calls: string[]): Entry | undefined {
	const named = entries.filter((entry) => entry.name === name);
	const count = calls.length > 0 && named.length > 1 ? splitArguments(calls[0]).length : 0;
	return count > 0 && named[0].method ? named.find((entry) => entry.method && entry.method.parameters.length >= count &&
		entry.method.parameters.filter((parameter) => !parameter.optional).length <= count) ?? named[0] : named[0];
}

/** Whether calls after the name of entry are those of the type called like it: `Popup.Lost(3)` next to `Popup(size Number)`,
 * `Bounty(level)` next to `Bounty Number`. */
export function isTypeCalled(entry: Entry, calls: string[], types: StrictType[]): boolean {
	const method = entry.method;
	if (!method || !typeNamed(method.name, types) || typeNamed(method.name, types)!.type.name !== method.name) {
		return false;
	}
	const count = calls.length > 0 ? splitArguments(calls[0]).length : 0;
	return method.parameters.length === 0 ? count > 0 && !typeNamed(method.returns, types)?.element
		: method.parameters.filter((parameter) => !parameter.optional).length > count;
}

/** Type of a member or method entry accessed on receiver without extra indexing brackets. */
export function entryType(entry: Entry, receiver: Resolved, types: StrictType[]): Resolved | undefined {
	return entryResolved(entry, receiver, [], types, 0);
}

/** What entry of receiver gives, brackets which are no arguments take an element: `Sprites(1)`, `Tower(1, kind)(2)`. */
function entryResolved(entry: Entry, receiver: Resolved, calls: string[], types: StrictType[], depth: number): Resolved | undefined {
	return entry.method ? elementAfter(returned(entry.method, receiver, types), calls.slice(entry.method.parameters.length > 0 ? 1 : 0),
		types) : elementAfter(memberResolved(entry.member!, entry.owner, types, depth + 1), calls, types);
}

function elementAfter(resolved: Resolved | undefined, indices: string[], types: StrictType[]): Resolved | undefined {
	return indices.reduce((current: Resolved | undefined) => {
		const get = current?.element ? undefined : current?.type.methods.find((method) => method.name === 'get' && method.returns !== 'Generic');
		return get ? typeNamed(get.returns, types) : current?.element
			? typeNamed(current.type.name === 'Dictionary' ? splitArguments(current.element)[1] ?? '' : current.element, types)
			: iterated(current, types);
	}, resolved);
}

export function memberResolved(member: StrictMember, own: StrictType, types: StrictType[], depth = 0): Resolved | undefined {
	const root = visibleOf.get(types) ?? types;
	let cache = resolvedMemberCache.get(root);
	if (cache?.has(member)) {
		return cache.get(member);
	}
	if (resolvingMembers.has(member)) {
		return member.type ? typeNamed(member.type, types) : undefined;
	}
	resolvingMembers.add(member);
	let result: Resolved | undefined;
	try {
		const initializer = memberInitializer(member);
		const isDerived = /^\w+ \w+ = /.test(member.text) && !isConstructor(initializer, own);
		if ((isDerived || !member.type || !typeNamed(member.type, types)) && initializer && depth <= 20) {
			const scope: Scope = { types: visibleFrom(own.file, types), own, locals: new Map(), loops: [] };
			result = resolve(initializer, scope, depth + 1);
		}
		result ??= member.type ? typeNamed(member.type, types) : undefined;
	} finally {
		resolvingMembers.delete(member);
	}
	if (depth <= 12) {
		if (!cache) {
			cache = new Map();
			resolvedMemberCache.set(root, cache);
		}
		cache.set(member, result);
	}
	return result;
}

/** `Vector2(1, 2)`, not `Vector2(1, 2).Length`, `List(Vector2)` (generic element) or an own method like `Sample(...)`. */
function isConstructor(value: string | undefined, own: StrictType): boolean {
	const name = /^[A-Z]\w*(?=\()/.exec(value ?? '')?.[0];
	return name !== undefined && !['List', 'Dictionary', 'Mutable'].includes(name) &&
		!own.methods.some((method) => method.name === name) &&
		closingBracket(value!.slice(name.length)) === value!.length - name.length - 1;
}

function memberInitializer(member: StrictMember): string | undefined {
	if (member.lines && member.lines.length > 1 && member.lines[0].trimEnd().endsWith('"""')) {
		return '""';
	}
	if (member.lines && member.lines.length > 1 && !/^[^=]+= \($/.test(member.lines[0])) {
		return /^[^=]+= (.+)$/.exec(joined(member.lines))?.[1]?.replace(/\s+with\s+.+$/, '').trim();
	}
	if (member.lines && member.lines.length > 1) {
		const first = member.lines.slice(1).map((line) => line.trim().replace(/,$/, '')).find((line) => line && line !== ')');
		return first ? `(${first}, ${first})` : undefined;
	}
	return /^[^=]+= (.+)$/.exec(member.text)?.[1]?.replace(/\s+with\s+.+$/, '').trim();
}

function scanTopLevel(text: string, visit: (index: number, character: string) => boolean | void): void {
	const code = withoutTexts(text);
	let depth = 0;
	for (let index = 0; index < code.length; index++) {
		const character = code[index];
		if (character === '(') {
			depth++;
		} else if (character === ')') {
			depth--;
		} else if (depth === 0 && character !== textCharacter && visit(index, character)) {
			return;
		}
	}
}

function splitConditional(text: string): { condition: string; thenBranch: string; elseBranch?: string } | undefined {
	let thenStart = -1;
	let nested = 0;
	let elseStart = -1;
	scanTopLevel(text, (index) => {
		if (index === 0 || !/\s/.test(text[index - 1])) {
			return false;
		}
		if (text.startsWith('then', index) && /\s/.test(text[index + 4] ?? '')) {
			if (thenStart < 0) {
				thenStart = index + 5;
			} else {
				nested++;
			}
		} else if (thenStart >= 0 && text.startsWith('else', index) && /\s/.test(text[index + 4] ?? '')) {
			if (nested === 0) {
				elseStart = index;
				return true;
			}
			nested--;
		}
		return false;
	});
	return thenStart >= 0 ? {
		condition: text.slice(0, thenStart - 5).trim(),
		thenBranch: text.slice(thenStart, elseStart < 0 ? text.length : elseStart),
		elseBranch: elseStart >= 0 ? text.slice(elseStart + 5) : undefined
	} : undefined;
}

function splitTopLevelWords(text: string, words: string[]): { parts: string[]; operators: string[] } | undefined {
	const parts: string[] = [];
	const operators: string[] = [];
	let start = 0;
	let skipUntil = 0;
	scanTopLevel(text, (index) => {
		if (index < skipUntil || index === 0 || !/\s/.test(text[index - 1])) {
			return;
		}
		const word = words.find((candidate) => text.startsWith(candidate, index) && /\s/.test(text[index + candidate.length] ?? ''));
		if (word) {
			parts.push(text.slice(start, index).trim());
			operators.push(word);
			start = index + word.length;
			skipUntil = start;
		}
	});
	if (operators.length === 0) {
		return undefined;
	}
	parts.push(text.slice(start).trim());
	return { parts, operators };
}

function hasTopLevelComparison(text: string): boolean {
	let found = false;
	scanTopLevel(text, (_index, character) => {
		if (character === '<' || character === '>') {
			found = true;
			return true;
		}
		return false;
	});
	return found;
}

function splitTopLevelOperators(text: string, targets: string[]): { parts: string[]; operators: string[] } | undefined {
	const parts: string[] = [];
	const operators: string[] = [];
	let start = 0;
	scanTopLevel(text, (index, character) => {
		if (!targets.includes(character) || index === 0) {
			return;
		}
		if (character === '-' && !isBinaryMinus(text, index) || character === '/' && /^\/[A-Z]/.test(text.slice(index, index + 2))) {
			return;
		}
		parts.push(text.slice(start, index).trim());
		operators.push(character);
		start = index + 1;
	});
	if (operators.length === 0) {
		return undefined;
	}
	parts.push(text.slice(start).trim());
	return { parts, operators };
}

function isBinaryMinus(text: string, index: number): boolean {
	if (!/\s/.test(text[index - 1]) || !/\s/.test(text[index + 1] ?? '')) {
		return false;
	}
	const before = text.slice(0, index).trimEnd();
	const lastWord = /\w+$/.exec(before)?.[0];
	return /[\w")]$/.test(before) && (!lastWord || !keywords.has(lastWord));
}

function splitConversion(text: string): string | undefined {
	let conversionAt = -1;
	scanTopLevel(text, (index) => {
		if (index > 0 && /\s/.test(text[index - 1]) && text.startsWith('to ', index)) {
			const candidate = text.slice(index + 3).trim();
			if (/^[A-Z][\w/]*(?:\([^)]*\))?$/.test(candidate)) {
				conversionAt = index + 3;
				return true;
			}
		}
		return false;
	});
	return conversionAt >= 0 ? text.slice(conversionAt).trim() : undefined;
}

function binaryResult(operator: string, left: Resolved | undefined, right: () => Resolved | undefined, types: StrictType[]):
	Resolved | undefined {
	const methods = left ? operators(left, operator, types) : [];
	const added = operator === '+' && left?.type.name !== 'Text' && left?.type.name !== 'List' ? right() : undefined;
	if (added && ['Text', 'List'].includes(added.type.name) &&
		!methods.some((method) => typeNamed(method.parameters[0]?.type ?? '', types)?.type === added.type)) {
		return instance(added);
	}
	if (methods.length > 0) {
		const other = methods.length > 1 ? right() : undefined;
		return returned(methods.find((method) => typeNamed(method.parameters[0]?.type ?? '', types)?.type === other?.type) ??
			methods[0], left!, types);
	}
	if (left?.type.name === 'Text' && operator === '+') {
		return left;
	}
	if (left?.type.name === 'List' && ['+', '-', '*', '/'].includes(operator)) {
		return left;
	}
	if (left?.type.name === 'Number' && ['+', '-', '*', '/', '%', '^'].includes(operator)) {
		if (operator === '+') {
			const other = right();
			if (other?.type.name === 'List') {
				return other;
			}
		}
		return left;
	}
	if (operator === '+') {
		const other = right();
		if (other?.type.name === 'List') {
			return other;
		}
	}
	return undefined;
}

/** The methods for operator of the type, else of the one member it has. */
function operators(resolved: Resolved, operator: string, types: StrictType[]): StrictMethod[] {
	const named = (type: StrictType) => type.methods.filter((method) => method.name === operator && method.returns);
	const members = resolved.type.members.filter((member) => member.text.startsWith('has '));
	const own = named(resolved.type);
	const lent = own.length === 0 && members.length === 1 ? typeNamed(members[0].type, types)?.type : undefined;
	return lent ? named(lent) : own;
}

function splitChain(chain: string): string[] {
	const number = /^-?\d+(\.\d+)?/.exec(chain)?.[0] ?? '';
	const segments = [number];
	const code = withoutTexts(chain);
	let depth = 0;
	for (let index = number.length; index < code.length; index++) {
		depth += code[index] === '(' ? 1 : code[index] === ')' ? -1 : 0;
		if (code[index] === '.' && depth === 0) {
			segments.push('');
		} else {
			segments[segments.length - 1] += chain[index];
		}
	}
	return number ? segments : segments.slice(segments[0] ? 0 : 1);
}

function resolveFirst(segment: string, scope: Scope, depth: number): Resolved | undefined {
	const { name, calls } = called(segment);
	if (segment.startsWith('(')) {
		const items = splitArguments(calls[0]);
		if (items.length <= 1) {
			return items.length === 0 ? undefined : elementAfter(resolve(items[0], scope, depth + 1), calls.slice(1), scope.types);
		}
		const list = typeNamed('List', scope.types)?.type;
		const element = resolve(items[0], scope, depth + 1);
		return list && elementAfter({ type: list, element: element ? element.element ? `${element.element}s` : element.type.name
			: undefined }, calls.slice(1), scope.types);
	}
	if (/^(-?\d|"|(true|false)$)/.test(segment)) {
		return typeNamed(valueType(segment, []), scope.types);
	}
	if (!name) {
		return undefined;
	}
	const narrowed = scope.narrowings?.get(name);
	if (narrowed) {
		const target = typeNamed(narrowed, scope.types);
		if (target) {
			return elementAfter(target, calls, scope.types);
		}
	}
	if (name === 'value' && scope.loops.length > 0) {
		const loops = scope.loops.slice(0, -1);
		return elementAfter(iterated(resolve(scope.loops[loops.length] || 'value', { ...scope, loops }, depth + 1), scope.types), calls,
			scope.types);
	}
	const parameter = scope.method?.parameters.find((candidate) => candidate.name === name);
	const ownMember = scope.own.members.find((candidate) => candidate.name === name);
	const declared = name === 'value' ? typeNamed(scope.own.name, scope.types)
		: name === 'index' ? typeNamed('Number', scope.types)
		: parameter ? typeNamed(parameter.type, scope.types) ??
			(parameter.value ? instance(resolve(parameter.value, { ...scope, method: undefined, locals: new Map() }, depth + 1)) : undefined)
		: ownMember ? memberResolved(ownMember, scope.own, scope.types, depth + 1)
		: name === 'logger' && scope.method ? typeNamed('Logger', scope.types) : undefined;
	const local = declared ? undefined : scope.locals.get(name);
	let value = declared;
	if (local) {
		const cache = scope.resolvedLocals;
		if (cache?.has(local)) {
			value = cache.get(local);
		} else {
			cache?.set(local, undefined);
			const localType = resolve(local.expression, { ...scope, loops: local.loops }, depth + 1);
			const element = local.keyword === 'for' ? iterated(localType, scope.types) : localType;
			value = local.part === undefined ? element : partOf(element, local.part, scope.types, depth);
			if (depth <= 12) {
				cache?.set(local, value);
			} else {
				cache?.delete(local);
			}
		}
	}
	if (value) {
		return elementAfter(value, calls, scope.types);
	}
	const entry = calledEntry(membersOf({ type: scope.own }, scope.types), name, calls);
	const type = typeNamed(name, scope.types);
	// A type beats what a member type lends.
	if (entry && (entry.owner === scope.own || type?.type.name !== name) && !isTypeCalled(entry, calls, scope.types)) {
		return entryResolved(entry, { type: scope.own }, calls, scope.types, depth);
	}
	const given = calls.length > 0 && ['List', 'Dictionary'].includes(name) && splitArguments(calls[0]).every((argument) =>
		explicitType(argument) === argument && typeNamed(argument, scope.types)) ? calls[0]
		: name === 'Dictionary' && calls.length > 0 ? inferredDictionaryElement(calls[0], scope, depth) : undefined;
	return type && (calls.length === 0 ? { ...type, isType: true } : elementAfter({ ...type, element: given, isType: false },
		calls.slice(1), scope.types));
}

function inferredDictionaryElement(argumentsText: string, scope: Scope, depth: number): string | undefined {
	const firstPair = splitArguments(argumentsText)[0]?.trim();
	if (!firstPair || !firstPair.startsWith('(') || !firstPair.endsWith(')')) {
		return undefined;
	}
	const pairParts = splitArguments(firstPair.slice(1, -1));
	if (pairParts.length !== 2) {
		return undefined;
	}
	const keyType = resolve(pairParts[0], scope, depth + 1);
	const valueTypeResolved = resolve(pairParts[1], scope, depth + 1);
	if (!keyType || !valueTypeResolved) {
		return undefined;
	}
	const format = (resolved: Resolved) => resolved.element ? `${resolved.type.name}(${resolved.element})` : resolved.type.name;
	return `${format(keyType)}, ${format(valueTypeResolved)}`;
}

function blockGuard(line: string): { name: string; type: string } | undefined {
	const match = /^\t+(?:else )?if (\w+) is ((?:[A-Z]\w*\/)*[A-Z]\w*)\s*$/.exec(line);
	return match ? { name: match[1], type: match[2] } : undefined;
}

/** Narrows names checked with `name is Type then ` earlier on the same line (when not already past its `else`). */
export function narrowedScope(scope: Scope, before: string): Scope {
	if (!before.includes(' is ') || !before.includes(' then ')) {
		return scope;
	}
	const code = withoutTexts(before);
	let additions: Map<string, string> | undefined;
	const pattern = /\b(\w+) is ((?:[A-Z]\w*\/)*[A-Z]\w*) then /g;
	for (const match of code.matchAll(pattern)) {
		const tail = code.slice(match.index! + match[0].length);
		if (!/\belse\b/.test(tail)) {
			additions ??= new Map(scope.narrowings);
			additions.set(match[1], match[2]);
		}
	}
	return additions ? { ...scope, narrowings: additions } : scope;
}

function packagedFirst(packages: string, segment: string, scope: Scope): Resolved | undefined {
	const { name, calls } = called(segment);
	const type = typeNamed(packages + name, scope.types);
	return type && (calls.length === 0 ? { ...type, isType: true } : elementAfter(type, calls.slice(1), scope.types));
}

function instance(resolved: Resolved | undefined): Resolved | undefined {
	return resolved && { type: resolved.type, element: resolved.element };
}

/** The type of the part of an element, `width` in `for width, height in sizes` is its first member. */
function partOf(element: Resolved | undefined, part: number, types: StrictType[], depth: number): Resolved | undefined {
	const parts = partsOf(element);
	if (parts[part]) {
		return typeNamed(parts[part], types);
	}
	const members = element?.element ? [] : element?.type.members.filter((member) => member.text.startsWith('has ')) ?? [];
	return members[part] ? memberResolved(members[part], element!.type, types, depth + 1) : iterated(element, types);
}

/** The types of the pairs in a dictionary or `List(key Text, mappedValue Number)`. */
function partsOf(resolved: Resolved | undefined): string[] {
	return resolved?.element?.includes(',') ? splitArguments(resolved.element).map((part) => part.replace(/^[a-z]\w* /, '')) : [];
}

// Infer loop values from list elements or iterator declarations. Enum values remain unknown.
function iterated(resolved: Resolved | undefined, types: StrictType[]): Resolved | undefined {
	if (partsOf(resolved).length > 1) {
		return typeNamed(`List(${resolved!.element})`, types);
	}
	if (resolved?.type.name === 'Dictionary') {
		return typeNamed('List', types);
	}
	const list = resolved?.element ? resolved : resolved?.type.members.map((member) => typeNamed(member.type, types))
		.find((member) => member?.element);
	const iterator = /^Iterator\((\w+)\)$/.exec(resolved?.type.methods.find((method) => method.name === 'for')?.returns ?? '');
	return list ? typeNamed(list.element!, types) : iterator ? typeNamed(iterator[1], types)
		: resolved?.type.members.some((member) => member.type === 'Iterator') ? resolved : undefined;
}

/** A method returning its own type keeps the element of the receiver, `numbers.Reverse` stays a list of Number. */
function returned(method: StrictMethod, receiver: Resolved, types: StrictType[]): Resolved | undefined {
	if (method.returns === 'Generic' && receiver.type.name === 'Dictionary' && ['First', 'Last'].includes(method.name)) {
		return typeNamed(receiver.element ? `List(${receiver.element})` : 'List', types);
	}
	const parts = method.returns === 'Generic' && receiver.type.name === 'List' ? partsOf(receiver) : [];
	const type = parts.length > 1 ? typeNamed(parts[['Value', 'Last', 'Y'].includes(method.name) ? 1 : 0], types)
		: method.returns === 'Generic' ? receiver.element ? typeNamed(receiver.element, types) : undefined
		: typeNamed(method.returns, types);
	return type?.type === receiver.type && !type.element ? { type: receiver.type, element: receiver.element } : type;
}

/** Members and named methods usable after a dot: the type's own, then those of each type it has (`has number`). */
export function membersOf(resolved: Resolved, types: StrictType[]): Entry[] {
	const cache = membersCache.get(types) ?? new Map<StrictType, Entry[]>();
	membersCache.set(types, cache);
	const found = cache.get(resolved.type) ?? collectMembers(resolved, types);
	// While a member is being looked up the ones it lends are missing.
	if (beingLent.size === 0) {
		cache.set(resolved.type, found);
	}
	return found;
}

function collectMembers(resolved: Resolved, types: StrictType[]): Entry[] {
	const delegated = resolved.type.members.filter((member) => member.text.startsWith('has ')).flatMap((member) => {
		const type = lentBy(member, resolved.type, types);
		return type && type !== resolved.type ? entries(type) : [];
	});
	return [...entries(resolved.type), ...delegated];
}

/** The type member lends its members and methods from, `Race` for `has race = Race.Start`. */
function lentBy(member: StrictMember, own: StrictType, types: StrictType[]): StrictType | undefined {
	const named = typeNamed(member.type, types)?.type;
	if (named) {
		return named;
	}
	const lent = lentCache.get(types) ?? new Map<StrictMember, StrictType | undefined>();
	lentCache.set(types, lent);
	// Finding the type may ask for the members of own again.
	if (!lent.has(member) && !beingLent.has(member)) {
		beingLent.add(member);
		lent.set(member, memberResolved(member, own, types)?.type);
		beingLent.delete(member);
	}
	return lent.get(member);
}

function entries(type: StrictType): Entry[] {
	const known = entriesCache.get(type) ?? [...type.members.map((member) => ({ owner: type, name: member.name, member })),
		...type.methods.filter((method) => isNamed(method.name)).map((method) => ({ owner: type, name: method.name, method }))];
	entriesCache.set(type, known);
	return known;
}

// Bodyless native types also count as traits.
export function isTrait(type: StrictType | undefined): boolean {
	return type !== undefined && type.methods.length > 0 && type.methods.every((method) =>
		method.tests.length + method.implementation.length === 0 && !/^[^\s(]+(\(.*\))? = /.test(method.header));
}

export function isNamed(name: string): boolean {
	return /^[A-Za-z]\w*$/.test(name) && !keywords.has(name);
}

/** The expression chain ending at the end of text, `numbers(0)` in `value + numbers(0)`. */
export function chainBefore(text: string): string {
	const code = withoutTexts(text);
	let depth = 0;
	let index = text.length;
	while (index > 0) {
		const character = code[index - 1];
		if (character === '"') {
			const start = index < 2 ? -1 : code.lastIndexOf('"', index - 2);
			if (start < 0) {
				break;
			}
			index = start;
			continue;
		}
		if (character === '(' && depth === 0 || depth === 0 && !/[\w.()]/.test(character)) {
			break;
		}
		depth += character === ')' ? 1 : character === '(' ? -1 : 0;
		index--;
	}
	return packageBefore(text.slice(0, index)) + text.slice(index);
}

/** The innermost call around the end of text with the index of the argument written there. */
export function callBefore(text: string): { callee: string; argument: number } | undefined {
	const opened: Array<{ index: number; commas: number }> = [];
	const code = withoutTexts(text);
	for (let index = 0; index < code.length; index++) {
		const character = code[index];
		if (character === '(') {
			opened.push({ index, commas: 0 });
		} else if (character === ')') {
			opened.pop();
		} else if (character === ',' && opened.length > 0) {
			opened[opened.length - 1].commas++;
		}
	}
	for (const open of opened.reverse()) {
		const callee = chainBefore(text.slice(0, open.index));
		if (callee) {
			return { callee, argument: open.commas };
		}
	}
	return undefined;
}

export function strictFiles(folder: string): string[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(folder, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => entry.isDirectory() ? isSkipped(entry.name) ? [] : strictFiles(path.join(folder, entry.name))
		: entry.name.endsWith('.strict') ? [path.join(folder, entry.name)] : []);
}

/** strictFiles in the same order without blocking the editor meanwhile and without looking into ignored folders (normalized),
 * data next to a program can be a hundred thousand folders. */
export async function strictFilesAsync(folder: string, ignored = new Set<string>()): Promise<string[]> {
	const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []);
	return (await Promise.all(entries.map(async (entry) => entry.isDirectory()
		? isSkipped(entry.name) || ignored.has(normalizeFsPath(path.join(folder, entry.name))) ? []
			: strictFilesAsync(path.join(folder, entry.name), ignored)
		: entry.name.endsWith('.strict') ? [path.join(folder, entry.name)] : []))).flat();
}

export function isSkipped(folderName: string): boolean {
	return folderName.startsWith('.') || skippedFolders.has(folderName);
}
