import { sameType } from './implementations';
import { argumentAt } from './navigationModel';
import { normalizeFsPath } from './paths';
import {
	callBefore, chainBefore, Entry, entryType, introducedLocal, isTrait, memberResolved, membersOf, narrowedScope, packageBefore, resolve, Resolved, Scope, scopesOf, statementBefore,
	StrictMember, StrictMethod, StrictType, typeNamed
} from './strictIndex';

export type Hint = { line: number; character: number; label: string; parameter: boolean };
export type Token = { line: number; character: number; length: number; type: string; modifiers: string[] };
export const tokenTypes = ['type', 'method', 'property', 'parameter', 'variable', 'enumMember'];
export const tokenModifiers = ['defaultLibrary', 'readonly', 'mutable', 'test'];
type Call = { callee: string; start: number; written: Array<{ start: number; text: string }> };

const names = /"(?:[^"\\]|\\.)*"|\d+(?:\.\d+)?|([A-Za-z_]\w*)/g;

/** ` Type` after a let (`name =`), `constant`, `mutable` and `for x in` names, the parameter or member name before an
 * argument like `Clamp(minimum 0.5)` or `Range(Start 1, ExclusiveEnd level)`. */
export function inlayHints(lines: string[], own: StrictType, types: StrictType[], from = 0, to = lines.length - 1): Hint[] {
	const scopes = scopesOf(types, own, lines, from, to);
	const methodHeaders = new Set(own.methods.map((method) => method.line));
	const rawLines = rawStringLines(own);
	return lines.slice(from, to + 1).flatMap((text, offset) => {
		const line = from + offset;
		if (rawLines.has(line)) {
			return [];
		}
		const { before: beforeScope, withLine: scope } = scopes[offset];
		const declared = introducedLocal(text, beforeScope);
		const local = declared && resolve(declared.name, scope);
		const head = declared ? declared.keyword === 'let' ? declared.name : `${declared.keyword} ${declared.name}` : '';
		const at = declared ? text.indexOf(head) : -1;
		const end = at < 0 ? 0 : at + head.length;
		const isMethodHeader = methodHeaders.has(line);
		return [...local ? [{ line, character: end, label: ` ${typeText(local)}`, parameter: false }] : [],
			...isMethodHeader ? [] : calls(text).flatMap((call) => {
				const methods = calledMethods(call.callee, scope).filter((method) =>
					method.parameters.length >= call.written.length);
				return call.written.flatMap((argument, index) => {
					const name = showParameterHint(argument.text, scope)
						? parameterName(methods, index, argument.text, scope) : undefined;
					const lastWord = /(\w+)$/.exec(argument.text)?.[1];
					return name && lastWord?.toLowerCase() !== name.toLowerCase()
						? [{ line, character: argument.start, label: name, parameter: true }] : [];
				});
			})];
	});
}

function rawStringLines(own: StrictType): Set<number> {
	const skipped = new Set<number>();
	for (const member of own.members) {
		if (member.lines && member.lines.length > 1 && member.lines[0].trimEnd().endsWith('"""')) {
			for (let offset = 1; offset < member.lines.length; offset++) {
				skipped.add(member.line + offset);
			}
		}
	}
	return skipped;
}

function showParameterHint(argument: string, scope: Scope): boolean {
	return argument !== '' && !/^\w+\s*=/.test(argument) && !resolve(argument, scope)?.isType;
}

/** Member declaration with inferred type when omitted, and the first 5 lines followed by `...` for multiline members. */
export function memberTooltip(member: StrictMember, owner: StrictType, types: StrictType[], multiline = true): string {
	const resolved = memberResolved(member, owner, types);
	const typeName = resolved ? typeText(resolved) : member.type;
	const firstLine = withMemberType(member.text, typeName);
	if (!member.lines || member.lines.length <= 1) {
		return firstLine;
	}
	if (!multiline) {
		return `${firstLine}...)`;
	}
	return [firstLine, ...member.lines.slice(1, 5), ...(member.lines.length > 5 ? ['\t...'] : [])].join('\n');
}

function withMemberType(line: string, typeName: string): string {
	const match = /^(has|constant|mutable) (\S+)(.*)$/.exec(line);
	if (!match || !typeName) {
		return line;
	}
	const [, keyword, name, rest] = match;
	return rest === '' || rest.startsWith(' =') || rest.startsWith(' with ')
		? `${keyword} ${name} ${typeName}${rest}` : line;
}

/** Every name that resolves: types (defaultLibrary from the Strict folder), methods, members, parameters and locals, with
 * the test modifier on test lines. */
export function semanticTokens(lines: string[], own: StrictType, types: StrictType[], root = ''): Token[] {
	const ownEntries = new Map<string, Entry>();
	for (const entry of membersOf({ type: own }, types)) {
		if (!ownEntries.has(entry.name)) {
			ownEntries.set(entry.name, entry);
		}
	}
	const methodHeaders = new Map(own.methods.map((method) => [method.line, method]));
	const rawLines = rawStringLines(own);
	const scopes = scopesOf(types, own, lines);
	return lines.flatMap((text, line) => {
		if (rawLines.has(line)) {
			return [];
		}
		const baseScope = scopes[line].withLine;
		const headerMethod = baseScope.method ? undefined : methodHeaders.get(line);
		const scope = headerMethod ? { ...baseScope, method: headerMethod } : baseScope;
		const test = scope.method && line > scope.method.line && line <= scope.method.line + scope.method.tests.length
			? ['test'] : [];
		return [...text.matchAll(names)].flatMap((match) => {
			const before = text.slice(0, match.index);
			const passed = match[1] && argumentAt(lines, line, { character: match.index!, word: match[1], dotted: before.endsWith('.'),
				isOuter: false }, scope);
			const token = passed ? passed.member ? entryToken(passed) : ['parameter']
				: !match[1] ? undefined : tokenOf(match[1], before, scope, ownEntries, root) ??
					(before.endsWith('.') ? tokenOf(match[1], statementBefore(lines, line, match.index!), scope, ownEntries, root) : undefined);
			return token ? [{ line, character: match.index!, length: match[1].length, type: token[0],
				modifiers: [...token.slice(1), ...test] }] : [];
		});
	});
}

/** Token type and modifiers of name, undefined when it does not resolve. */
function tokenOf(name: string, before: string, scope: Scope, ownEntries: Map<string, Entry>, root: string): string[] | undefined {
	if (before.endsWith('.')) {
		const prefix = before.slice(0, -1);
		const receiver = resolve(chainBefore(prefix), narrowedScope(scope, prefix));
		const entry = receiver && membersOf(receiver, scope.types).find((candidate) => candidate.name === name);
		return entry ? entryToken(entry) : undefined;
	}
	const local = scope.locals.get(name);
	const entry = ownEntries.get(name);
	const packages = packageBefore(before);
	const type = /^[A-Z]/.test(name) ? typeNamed(packages + name, scope.types)?.type : undefined;
	return packages && type ? typeToken(type, root)
		: scope.method?.parameters.some((parameter) => parameter.name === name) ? ['parameter']
		: local ? ['variable', ...local.keyword === 'mutable' ? ['mutable'] : local.keyword === 'for' ? [] : ['readonly']]
		: entry ? entryToken(entry) : name === 'logger' && scope.method ? ['variable', 'readonly']
		: type ? typeToken(type, root) : undefined;
}

function typeToken(type: StrictType, root: string): string[] {
	return ['type', ...isInside(type.file, root) ? ['defaultLibrary'] : []];
}

function entryToken(entry: Entry): string[] {
	const keyword = entry.member?.text.split(' ')[0];
	return entry.method ? ['method'] : keyword === 'constant' ? ['enumMember']
		: ['property', ...keyword === 'mutable' ? ['mutable'] : []];
}

function isInside(file: string, folder: string): boolean {
	return folder !== '' && normalizeFsPath(file).startsWith(`${normalizeFsPath(folder)}/`);
}

/** The type the code at the end of before needs: the parameter type of the call around it, else the return type on the
 * last line of a method. */
export function expectedType(before: string, scope: Scope, line: number): string | undefined {
	const call = callBefore(before);
	return call ? calledMethods(call.callee, scope).find((method) => method.parameters.length > call.argument)
		?.parameters[call.argument].type : scope.method && line === scope.method.line + scope.method.tests.length +
		scope.method.implementation.length ? scope.method.returns : undefined;
}

export function fits(expression: string, expected: string | undefined, scope: Scope): boolean {
	const resolved = expected ? resolve(expression, scope) : undefined;
	return resolved !== undefined && sameType(typeText(resolved), expected!);
}

export function fitsEntry(entry: Entry, receiver: Resolved, expected: string | undefined, types: StrictType[]): boolean {
	const resolved = expected ? entryType(entry, receiver, types) : undefined;
	return resolved !== undefined && sameType(typeText(resolved), expected!);
}

export function fitsType(typeName: string, expected: string | undefined): boolean {
	return expected !== undefined && sameType(typeName, expected);
}

// Ambiguous overloads require an exact literal type match; numeric literals do not match Byte parameters.
function parameterName(methods: StrictMethod[], index: number, literalText: string, scope: Scope): string | undefined {
	const parameters = methods.map((method) => method.parameters[index]);
	const type = resolve(literalText, scope)?.type;
	return (parameters.length > 1 ? parameters.filter((parameter) => typeNamed(parameter.type, scope.types)?.type === type)
		: parameters)[0]?.name;
}

/** Calls closed in text with their arguments, `(1, 2)` without a name in front is a list, not a call. */
function calls(text: string): Call[] {
	const closed: Call[] = [];
	const open: Call[] = [];
	let inText = false;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		const current = open[open.length - 1];
		inText = character === '"' && text[index - 1] !== '\\' ? !inText : inText;
		if (!inText && character === '(') {
			open.push({ callee: chainBefore(text.slice(0, index)), start: index + 1, written: [] });
		} else if (!inText && current && (character === ',' || character === ')')) {
			const argument = text.slice(current.start, index);
			current.written.push({ start: current.start + argument.length - argument.trimStart().length,
				text: argument.trim() });
			current.start = index + 1;
			if (character === ')') {
				closed.push(open.pop()!);
			}
		}
	}
	return closed.filter((call) => call.callee);
}

/** Methods a call of callee reaches: the constructors of a type or the named methods of its receiver, those of every type
 * when anyReceiver and the receiver is unknown. */
export function calledMethods(callee: string, scope: Scope, anyReceiver = false): StrictMethod[] {
	const dot = callee.lastIndexOf('.');
	const name = callee.slice(dot + 1);
	const own = dot < 0 ? scope.own.methods.filter((method) => method.name === name) : [];
	const type = dot < 0 && own.length === 0 ? typeNamed(name, scope.types)?.type : undefined;
	if (own.length > 0 || type) {
		return own.length > 0 ? own : constructors(type!, scope.types);
	}
	const receiver = dot > 0 ? resolve(callee.slice(0, dot), scope) : { type: scope.own };
	const entries = receiver ? membersOf(receiver, scope.types)
		: anyReceiver ? scope.types.flatMap((candidate) => membersOf({ type: candidate }, [])) : [];
	return entries.flatMap((entry) => entry.name === name && entry.method ? [entry.method] : []);
}

/** The `from` methods of a type and the constructor of its members, constants and traits (`has iterator`) are not passed. */
export function constructors(type: StrictType, types: StrictType[]): StrictMethod[] {
	const from = type.methods.filter((method) => method.name === 'from').map((method) =>
		({ ...method, header: type.name + method.header.slice(4) }));
	const members = type.members.filter((member) => !member.text.startsWith('constant ') &&
		!isTrait(typeNamed(member.type, types)?.type));
	return from.length > 0 && members.length === 0 ? from : [...from, {
		name: type.name, header: `${type.name}(${members.map((member) => member.name).join(', ')})`, line: 0, endLine: 0,
		parameters: members.map((member) => ({ name: member.name, type: member.type, optional: false })),
		returns: type.name, tests: [], implementation: []
	}];
}

/** `Numbers` for a list of Number, `List(Texts)` or `Iterator(Number)` for other generic types, else the type name. */
export function typeText(resolved: Resolved): string {
	return !resolved.element ? resolved.type.name : resolved.type.name === 'List' && /^\w+$/.test(resolved.element) &&
		!resolved.element.endsWith('s') ? `${resolved.element}s` : `${resolved.type.name}(${resolved.element})`;
}

export type FolderStats = Record<'types' | 'lines' | 'members' | 'constants' | 'methods' | 'tests' | 'expressions', number>;

/** Counts of the types directly in folder: lines end at the last member or method of a type, expressions are the method lines
 * after the tests. */
export function folderStats(types: StrictType[], folder: string): FolderStats {
	const own = types.filter((type) => normalizeFsPath(type.file).replace(/\/[^/]*$/, '') === normalizeFsPath(folder));
	const sum = (count: (type: StrictType) => number) => own.reduce((total, type) => total + count(type), 0);
	const methodLines = (part: 'tests' | 'implementation') => sum((type) =>
		type.methods.reduce((total, method) => total + method[part].length, 0));
	const constants = sum((type) => type.members.filter((member) => member.text.startsWith('constant ')).length);
	return {
		types: own.length,
		lines: sum((type) => Math.max(0, ...type.methods.map((method) => method.endLine + 1),
			...type.members.map((member) => member.line + (member.lines?.length ?? 1)))),
		members: sum((type) => type.members.length) - constants, constants, methods: sum((type) => type.methods.length),
		tests: methodLines('tests'), expressions: methodLines('implementation')
	};
}
