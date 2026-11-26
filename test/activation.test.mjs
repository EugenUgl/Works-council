// Contract of one delegated call as the running DSH exposes it.
//
// Two regressions from the deployed build are pinned here, both invisible to
// the older harnesses because their stubs were too forgiving:
//
// 1. `ctx.subagents.startActivation` takes a FLAT spec. The plugin used to pass
//    `request: { parent, prompt, cwd, agentOptions }`, so `spec.parent` was
//    undefined and the service threw on `spec.parent.id` before a child
//    existed. Every delegated call fell back; `delegate_io_status` reported
//    `completed: 0`, `fallbacks: N`, lastError "Cannot read properties of
//    undefined (reading 'id')". The stub therefore inspects the spec instead of
//    ignoring it: a parameterless `startActivation()` is what hid this.
//
// 2. The escalate hint rendered the result through the tool's own
//    `output.render` with `undefined` arguments. Real `read` runs
//    `parseReadArgs(args)` there, which dereferences `args.file_path`, so the
//    hint threw and the fallback result was lost. Because the hint rides the
//    fallback result, the first two failed delegations poisoned every later
//    call of that tool. The stub's `render` dereferences `args.file_path` on
//    purpose, exactly like the real tool.
import assert from 'node:assert/strict';
import { apply } from '../index.js';

/** Build a stub Host context whose `read` renders like the real one. */
function harness(config) {
	const handlers = new Map();
	const rootTools = new Map();
	const specs = [];
	const warnings = [];
	let childSeq = 0;

	const realRead = {
		name: 'read',
		description: 'Read a UTF-8 text file and return line-numbered content.',
		parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
		output: {
			schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
			// The real tool's renderer starts with `parseReadArgs(args, limit)`,
			// so an `undefined` argument throws here just as it does in DSH.
			render(args, value) {
				if (args === undefined) throw new TypeError("Cannot read properties of undefined (reading 'file_path')");
				if (config.brokenRender === true) throw new Error('renderer is broken');
				return [{ type: 'text', text: `${args.file_path}: ${value.text}` }];
			},
		},
		async execute(args) {
			return { text: `direct:${args.file_path}` };
		},
	};

	const root = {
		id: 'agent-root',
		session: { id: 'session-1', header: { origin: 'root', cwd: 'C:\\ws' } },
		ctx: {
			tools: {
				register(tool) {
					rootTools.set(tool.name, tool);
					return () => rootTools.delete(tool.name);
				},
			},
			effect(fn) {
				fn();
			},
		},
		model: { current: () => ({ provider: 'main', model: 'main-model' }) },
	};

	/** Emit the worker's tool result and settle its turn. */
	function runTurn(childId) {
		const emit = (event) => {
			for (const listener of handlers.get('session/event') ?? []) listener({ id: childId }, event);
		};
		emit({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'worker-result' }] } } });
		emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
	}

	const ctx = {
		logger: {
			info() {},
			warn(...args) {
				warnings.push(args);
			},
		},
		get(name) {
			if (name === 'settings') return { configure() {}, describe: () => [] };
			return undefined;
		},
		on(event, listener) {
			handlers.set(event, [...(handlers.get(event) ?? []), listener]);
		},
		effect(fn) {
			fn();
		},
		tools: {
			register() {
				return () => {};
			},
			get(name) {
				return name === 'read' ? realRead : undefined;
			},
		},
		agents: { list: () => [root], get: () => undefined },
		subagents: {
			async startActivation(spec) {
				// The spec is what this test is about: a missing parameter here
				// is the bug, not a convenience.
				if (spec === undefined) throw new Error('startActivation was called without a spec');
				specs.push(spec);
				childSeq += 1;
				const childId = `child-${childSeq}`;
				if (config.failDelegation === true) {
					return {
						childId,
						messageId: 'm',
						result: Promise.reject(new TypeError("Cannot read properties of undefined (reading 'id')")),
						dispose: async () => {},
					};
				}
				const result = new Promise((resolve) => {
					setImmediate(() => {
						runTurn(childId);
						resolve({ stopReason: 'completed' });
					});
				});
				return { childId, messageId: 'm', result, dispose: async () => {} };
			},
			async sendMessage(_sender, childId) {
				// A resident worker: the second call of a task continues the child.
				if (config.failDelegation === true) throw new Error('delegate-io stub: the worker session is gone');
				runTurn(childId);
				return 'm';
			},
			interrupt() {},
			async drainChildren() {},
		},
	};

	apply(ctx, {
		readEnabled: true,
		webEnabled: false,
		writeEnabled: false,
		thinkEnabled: true,
		readProvider: 'worker',
		readModel: 'worker-model',
		readReasoningEffort: '',
		thinkEscalateAfter: 2,
		fallbackToDirect: true,
		// Never let a test hang on the real 15-minute worker budget.
		requestTimeoutMs: 2000,
		...config,
	});

	return { root, rootTools, specs, warnings };
}

/** Run one tool call as the root agent. */
function call(h, args) {
	return h.rootTools.get('read').execute(args, { agent: h.root, signal: new AbortController().signal });
}

// 1. The delegated call succeeds, and the spec is flat: `parent`, `prompt`,
//    `cwd` and `agentOptions` sit at the top level, not under `request`.
{
	const h = harness({});
	assert.deepEqual(await call(h, { file_path: 'a.txt' }), { 'delegate-io': { text: 'worker-result' } });
	const spec = h.specs[0];
	assert.ok(spec, 'the activation was started');
	assert.equal(spec.parent, h.root, 'parent is passed at the top level');
	assert.equal(spec.request, undefined, 'no nested request bag: the service reads spec.parent');
	assert.equal(Array.isArray(spec.prompt), true, 'the prompt is a content array');
	assert.equal(spec.prompt[0].type, 'text');
	assert.equal(typeof spec.prompt[0].text, 'string');
	assert.equal(spec.cwd, 'C:\\ws');
	assert.deepEqual(spec.agentOptions, { provider: 'worker', model: 'worker-model' });
	assert.equal(spec.delivery, 'caller');
	assert.equal(typeof spec.provider, 'string');
}

// 2. A worker that never starts is recovered by the direct call. The first
//    failure is below the escalation threshold, so the result is untouched.
{
	const h = harness({ failDelegation: true });
	const first = await call(h, { file_path: 'b.txt' });
	assert.deepEqual(first, { text: 'direct:b.txt' }, 'the fallback returns the real tool result');
}

// 3. The second consecutive failure crosses `thinkEscalateAfter` (2) and the
//    hint is appended. This is the exact call that used to throw
//    "Cannot read properties of undefined (reading 'file_path')": the hint
//    rendered the result with `undefined` arguments, and the recovered file
//    content was destroyed on the way out.
{
	const h = harness({ failDelegation: true });
	await call(h, { file_path: 'b.txt' });
	const second = await call(h, { file_path: 'c.txt' });
	assert.ok(second !== null && typeof second === 'object', 'the call still returns a result');
	assert.ok(second['delegate-io'], 'the result travels in the delegate-io envelope');
	assert.match(second['delegate-io'].text, /^c\.txt: direct:c\.txt/, 'the rendered result keeps its content');
	assert.match(second['delegate-io'].text, /"read" has failed 2 times in a row/, 'the hint rides the recovered result');
	assert.match(second['delegate-io'].text, /delegate_think/, 'the thinker is on, so the hint names it');
}

// 4. A renderer that throws for any reason costs the hint, never the result:
//    the raw tool value comes back and the failure is logged (rule 5).
{
	const h = harness({ failDelegation: true, brokenRender: true, thinkEscalateAfter: 1 });
	const result = await call(h, { file_path: 'd.txt' });
	assert.deepEqual(result, { text: 'direct:d.txt' }, 'the direct result is returned untouched');
	assert.equal(h.warnings.length > 0, true, 'the failed hint render is reported, not swallowed');
}

console.log('delegate-io: activation contract checks passed');
