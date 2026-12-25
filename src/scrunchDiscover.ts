export type DiscoveredTest = {
	expression: string;
	lineNumber: number;
};

export type DiscoveredMethod = {
	name: string;
	header: string;
	lineNumber: number;
	tests: DiscoveredTest[];
	implementation: DiscoveredTest[];
	runnable: boolean;
};

const memberPrefix = /^(has|constant|mutable|implement)\b/;
const implementationStart = /^(?:for |if |return |constant |mutable )|^\w+ = /;
const memberIdentifier = /\b(value|other)\b/;

export function typeNameFromPath(filePath: string): string {
	const base = filePath.replace(/\\/g, '/').split('/').pop() ?? filePath;
	return base.replace(/\.strict$/i, '');
}

export function discoverStrictTests(source: string): DiscoveredMethod[] {
	const lines = source.split(/\r?\n/);
	const methods: Array<DiscoveredMethod & { body: DiscoveredTest[] }> = [];
	let current: (DiscoveredMethod & { body: DiscoveredTest[] }) | undefined;
	for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
		const line = lines[lineNumber];
		if (line.length === 0) {
			continue;
		}
		if (line.startsWith('\t') || line.startsWith(' ')) {
			if (!current) {
				continue;
			}
			const stripped = line.replace(/^[\t ]+/, '');
			const indent = line.length - stripped.length;
			if (stripped.length > 0) {
				(indent === 1 ? current.body : current.implementation).push({ expression: stripped, lineNumber });
			}
			continue;
		}
		if (memberPrefix.test(line)) {
			current = undefined;
			continue;
		}
		current = {
			name: methodName(line), header: line, lineNumber, tests: [], implementation: [], body: [],
			runnable: isRunnableHeader(line)
		};
		methods.push(current);
	}
	for (const method of methods) {
		method.tests = inferTests(method.body);
		const testLines = new Set(method.tests.map((test) => test.lineNumber));
		method.implementation = [...method.body.filter((line) => !testLines.has(line.lineNumber)), ...method.implementation]
			.sort((first, second) => first.lineNumber - second.lineNumber);
	}
	return methods.map(({ name, header, lineNumber, tests, implementation, runnable }) => ({
		name, header, lineNumber, tests, implementation, runnable
	}));
}

export function isRunnableHeader(header: string): boolean {
	const rest = header.slice(methodName(header).length);
	if (!rest.startsWith('(')) {
		return true;
	}
	const inside = rest.slice(1, closingBracket(rest)).trim();
	return inside.length === 0 || inside.split(',').every((part) => part.includes('='));
}

/** A header ending in slow or native (optionally followed by exact) marks functional tests, which typing runs skip; native ones only run natively. */
export function isSlowHeader(header: string): boolean {
	return /\s(?:slow|native)(?:\s+(?:slow|native|exact))*\s*$/.test(header);
}

export function isNativeHeader(header: string): boolean {
	return /\snative(?:\s+(?:slow|exact))*\s*$/.test(header);
}

/** Index of the bracket closing the one text starts with, brackets in texts are skipped. */
export function closingBracket(text: string): number {
	const code = withoutTexts(text);
	let depth = 0;
	for (let index = 0; index < code.length; index++) {
		depth += code[index] === '(' ? 1 : code[index] === ')' ? -1 : 0;
		if (depth === 0) {
			return index;
		}
	}
	return text.length;
}

/** Stands for a character within quotes in withoutTexts. */
export const textCharacter = '\0';

/** text with textCharacter for everything within quotes, brackets, commas and words there are no code. */
export function withoutTexts(text: string): string {
	return text.includes('"') ? text.replace(/"(?:[^"\\]|\\.)*("?)/g, (literal, end) =>
		`"${textCharacter.repeat(literal.length - 1 - end.length)}${end}`) : text;
}

function methodName(header: string): string {
	const match = header.match(/^([^\s(]+)/);
	return match?.[1] ?? header;
}

/** Leading lines before the last one, a `constant` directly followed by a test belongs to the tests like in Strict. */
function inferTests(body: DiscoveredTest[]): DiscoveredTest[] {
	const candidates = body.slice(0, -1);
	const tests: DiscoveredTest[] = [];
	for (const [index, line] of candidates.entries()) {
		const isConstant = line.expression.startsWith('constant ') && isTest(candidates[index + 1]?.expression ?? '');
		if (!isConstant && !isTest(line.expression)) {
			break;
		}
		tests.push(...isConstant ? [] : [line]);
	}
	return tests;
}

// Without type inference, leading lines are classified by syntax; member, parameter and keyword starts are excluded.
export function isTest(expression: string): boolean {
	return !implementationStart.test(expression) && !/^(?!(not|true|false)\b)[a-z]/.test(expression) &&
		!(memberIdentifier.test(expression) && !/\bis\b/.test(expression));
}
