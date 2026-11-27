// Offline checks for the shell worker (D29, stage 2).
//
// The stub worker scripts one turn per call. The point of these cases is the
// capture, not the command: the `pwsh` clone must hand back the worker's
// `tool/result` verbatim — never the model's answer — and must not delegate
// twice or recurse. Stage 2 keeps the real tool behind `state.tools`, so a
// direct run (a disabled task, a child caller, a fallback) is observable.
import assert from 'node:assert/strict';
import { apply } from '../index.js';

/** Build a stub Host context with scripted worker turns and a count of real pwsh calls. */
function harness(config) {
	const handlers = new Map();
	const globalTools = new Map();
	const rootTools = new Map();
	const calls = { pwsh: 0, workerPrompts: [], children: [] };
	const script = [];
	let childSeq = 0;
	/** Live child agents by id: the registry the plugin resolves workers in. */
	const liveAgents = new Map();

	const realPwsh = {
		name: 'pwsh',
		description: 'Execute a PowerShell command.',
		parameters: { type: 'object', properties: { command: { type: 'string' } } },
		output: {
			schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
			render: (_args, value) => [{ type: 'text', text: value.text }],
		},
		async execute() {
			calls.pwsh += 1;
			return 'direct shell output';
		},
	};

	/** The real file reader, used only by the persona case. */
	const realRead = {
		name: 'read',
		description: 'Read a file.',
		parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
		output: {
			schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
			render: (_args, value) => [{ type: 'text', text: value.text }],
		},
		async execute() {
			return 'direct read';
		},
	};

	/** Emit one worker turn: each scripted entry is applied in order, then turn/end. */
	function runTurn(childId, prompt) {
		calls.workerPrompts.push(prompt);
		const entry = script.shift();
		if (entry === undefined) throw new Error('no scripted worker turn left');
		const emit = (event) => {
			for (const listener of handlers.get('session/event') ?? []) listener({ id: childId }, event);
		};
		if (entry.toolResult !== undefined) {
			emit({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: entry.toolResult }] } } });
		}
		if (entry.fail !== undefined) throw new Error(entry.fail);
		if (entry.answer !== undefined) {
			emit({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: entry.answer }] } } });
		}
		emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
	}

	const ctx = {
		logger: { info() {}, warn() {} },
		get(name) {
			if (name === 'settings') return { configure() {}, describe: () => [] };
			// `toolVisibility` asks the registry the same way an executor does,
			// through the context service; without it every global tool would
			// read as `registered: false`.
			if (name === 'tools') {
				return {
					get: (tool, _agent) => (tool === 'pwsh' ? realPwsh : globalTools.get(tool)),
				};
			}
			return undefined;
		},
		on(event, listener) {
			handlers.set(event, [...(handlers.get(event) ?? []), listener]);
		},
		effect(fn) {
			fn();
		},
		tools: {
			register(tool) {
				globalTools.set(tool.name, tool);
				return () => globalTools.delete(tool.name);
			},
			get(name) {
				// The registries the plugin asks for. The context service also
				// answers `read`, which the stage-2 persona case delegates to
				// prove that the shell persona did not leak into other tasks.
				if (name === 'pwsh') return realPwsh;
				if (name === 'read') return realRead;
				return undefined;
			},
		},
		agents: {
			list: () => [root, ...liveAgents.values()],
			get: (id) => liveAgents.get(id),
		},
		subagents: {
			async startActivation(spec) {
				childSeq += 1;
				const childId = `child-${childSeq}`;
				calls.children.push(childId);
				liveAgents.set(childId, { id: childId, status: 'idle', session: { id: childId } });
				const prompt = spec.prompt[0].text;
				const result = new Promise((resolve, reject) => {
					setImmediate(() => {
						try {
							runTurn(childId, prompt);
							resolve({ stopReason: 'completed' });
						} catch (error) {
							// A worker turn that fails settles the activation as a
							// rejection, the way a crashed child does: the plugin has
							// to report it, not crash the caller's process.
							reject(error);
						}
					});
				});
				return { childId, messageId: 'm', result, dispose: async () => {} };
			},
			async sendMessage(_sender, childId, content) {
				runTurn(childId, content[0].text);
				return 'm';
			},
			interrupt() {},
			async drainChildren(_parent, childIds = []) {
				for (const id of childIds) liveAgents.delete(id);
			},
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
		model: { current: () => ({ provider: 'p', model: 'm' }) },
	};

	apply(ctx, {
		readEnabled: false,
		webEnabled: false,
		writeEnabled: false,
		thinkEnabled: false,
		shellEnabled: true,
		maxResultChars: 0,
		fallbackToDirect: true,
		...config,
	});

	return { root, rootTools, globalTools, calls, script };
}

/** Run one global tool as the root agent. */
function call(h, name, args) {
	return h.globalTools.get(name).execute(args, { agent: h.root, signal: new AbortController().signal });
}

// 1. Stage 2 (D29): `pwsh` is cloned on the root agent, so the main agent's
//    own shell is delegated. `delegate_shell` stays registered for sessions
//    that still reference it but is no longer part of the visibility contract.
{
	const h = harness({});
	assert.ok(h.rootTools.has('pwsh'), 'stage 2 registers the pwsh clone');
	const live = await call(h, 'delegate_io_status', {});
	assert.ok(live.tools.tools.delegate_think !== undefined, 'the global tools are still reported');
	assert.equal(live.tools.tools.delegate_shell, undefined, 'delegate_shell left the visibility contract');
	assert.ok(
		live.agents[0].mounted.includes('pwsh'),
		'the status reports pwsh as a delegated tool, not as a missing one',
	);
}

// 2. The clone hands over the worker's tool/result, verbatim — not its answer.
//    `pwsh` returns stdout and stderr in one text, so any reshaping would drop
//    data.
{
	const h = harness({});
	const output = 'PS C:\\ws> echo hi\r\nhi\r\n[stderr]\r\nnoise\r\n[exit code: 0]';
	h.script.push({ toolResult: output, answer: 'OK' });
	const shadow = h.rootTools.get('pwsh');
	const result = await shadow.execute({ command: 'echo hi', description: 'echo' }, { agent: h.root, signal: new AbortController().signal });
	assert.equal(result['delegate-io'].text, output, 'the tool result is handed over verbatim');
	assert.equal(h.calls.pwsh, 0, 'the real pwsh did not run in the main agent');
	assert.equal(h.calls.children.length, 1, 'the call went to a worker session');
	assert.match(h.calls.workerPrompts[0], /shell worker/);
	assert.match(h.calls.workerPrompts[0], /"command":"echo hi"/);
	// The shell persona is its own, not the shared `persona`: a command that
	// fails must be reported, not retried or worked around.
	assert.match(h.calls.workerPrompts[0], /do not work around a sandbox refusal/);
	assert.doesNotMatch(h.calls.workerPrompts[0], /Execute the one task in this message/);
}

// 2b. The shell persona is used for `shell` only: a delegated `read` keeps the
//     shared persona, so this difference stays one branch and not a rewrite.
{
	const h = harness({ readEnabled: true });
	h.script.push({ toolResult: 'file text' });
	const shadow = h.rootTools.get('read');
	await shadow.execute({ file_path: 'a.txt' }, { agent: h.root, signal: new AbortController().signal });
	assert.match(h.calls.workerPrompts[0], /Execute the one task in this message/);
	assert.doesNotMatch(h.calls.workerPrompts[0], /sandbox refusal/);
}

// 3. The pool is three slots and a serial task stays on slot 0 (invariant 8,
//    D29): the history of the shell worker is what makes later calls cheap.
{
	const h = harness({});
	h.script.push({ toolResult: 'first' });
	const shadow = h.rootTools.get('pwsh');
	const first = await shadow.execute({ command: 'a', description: 'a' }, { agent: h.root, signal: new AbortController().signal });
	assert.equal(first['delegate-io'].text, 'first');
	assert.equal(h.calls.children.length, 1);

	h.script.push({ toolResult: 'second' });
	const second = await shadow.execute({ command: 'b', description: 'b' }, { agent: h.root, signal: new AbortController().signal });
	assert.equal(second['delegate-io'].text, 'second');
	assert.equal(h.calls.children.length, 1, 'the second call reused the resident session');
}

// 4. Three simultaneous calls occupy three slots: the pool is not one session.
{
	const h = harness({});
	h.script.push({ toolResult: 'one' }, { toolResult: 'two' }, { toolResult: 'three' });
	const shadow = h.rootTools.get('pwsh');
	const signal = new AbortController().signal;
	const results = await Promise.all([
		shadow.execute({ command: '1', description: '1' }, { agent: h.root, signal }),
		shadow.execute({ command: '2', description: '2' }, { agent: h.root, signal }),
		shadow.execute({ command: '3', description: '3' }, { agent: h.root, signal }),
	]);
	assert.deepEqual(
		results.map((entry) => entry['delegate-io'].text).sort(),
		['one', 'three', 'two'],
	);
	assert.equal(h.calls.children.length, 3, 'three pool slots started three sessions');
	const live = await call(h, 'delegate_io_status', {});
	const slots = live.agents[0].workers.filter((worker) => worker.task === 'shell');
	assert.equal(slots.length, 3, 'the status reports three shell slots');
	assert.deepEqual(
		slots.map((worker) => worker.slot),
		[0, 1, 2],
	);
}

// 5. A switched-off task runs the real `pwsh` directly and starts no worker:
//    the task switch is read per call (invariant 3), and "off" means "the main
//    agent does it itself", not "refuse".
{
	const h = harness({ shellEnabled: false });
	const shadow = h.rootTools.get('pwsh');
	const result = await shadow.execute({ command: 'a', description: 'a' }, { agent: h.root, signal: new AbortController().signal });
	assert.equal(result, 'direct shell output');
	assert.equal(h.calls.pwsh, 1, 'the real pwsh ran in the main agent');
	assert.equal(h.calls.children.length, 0, 'no worker session was started');
}

// 6. A delegated child that somehow resolves the clone falls through to the
//    real tool instead of delegating again (D4): no recursion, no second hop.
{
	const h = harness({});
	h.script.push({ toolResult: 'child output' });
	const shadow = h.rootTools.get('pwsh');
	const result = await shadow.execute({ command: 'a', description: 'a' }, { agent: { id: 'child' }, signal: new AbortController().signal });
	assert.equal(result, 'direct shell output', 'a non-root caller gets the real tool result');
	assert.equal(h.calls.children.length, 0, 'no worker session was started for a child');
}

// 7. A failed worker degrades explicitly (invariant 11): with `fallbackToDirect`
//    the command runs in the main agent, the failure is counted, and the caller
//    still gets a result instead of an exception.
{
	const h = harness({ shellEnabled: true, fallbackToDirect: true });
	h.script.push({ fail: 'the worker died' });
	const shadow = h.rootTools.get('pwsh');
	const result = await shadow.execute({ command: 'a', description: 'a' }, { agent: h.root, signal: new AbortController().signal });
	assert.equal(result, 'direct shell output', 'the direct result replaces the failed delegation');
	assert.equal(h.calls.pwsh, 1);
	const live = await call(h, 'delegate_io_status', {});
	assert.ok(live.agents[0].failures >= 1, 'the failure is counted for the escalate gate');
}

// 8. With `fallbackToDirect` off the error is thrown, not swallowed: a silent
//    empty result would look like a command that printed nothing.
{
	const h = harness({ shellEnabled: true, fallbackToDirect: false });
	h.script.push({ fail: 'the worker died' });
	const shadow = h.rootTools.get('pwsh');
	await assert.rejects(
		shadow.execute({ command: 'a', description: 'a' }, { agent: h.root, signal: new AbortController().signal }),
		/the worker died/,
	);
	assert.equal(h.calls.pwsh, 0, 'no silent direct run when fallback is switched off');
}

// 9. A blind token meter must not let a shell worker run forever. The meter
//    prices a delegated child through events nothing feeds it, so `contextTokens`
//    stays 0 while the session grows without bound: observed live as 2.2M tokens
//    against a 100K limit, with the process still carrying the sandbox it was
//    created in. The call counter is the second trigger, and it applies to the
//    shell worker only — the reader must stay resident as before (D15).
{
	const h = harness({ shellEnabled: true, readEnabled: true, maxJobsPerWorker: 2, shellMaxContextTokens: 100000 });
	const shadow = h.rootTools.get('pwsh');
	const signal = new AbortController().signal;
	for (const command of ['a', 'b', 'c']) {
		h.script.push({ toolResult: command });
		await shadow.execute({ command, description: command }, { agent: h.root, signal });
	}
	assert.equal(h.calls.children.length, 2, 'the blind shell worker was replaced once its call counter was spent');
	const live = await call(h, 'delegate_io_status', {});
	const reasons = Object.keys(live.agents[0].recycleReasons);
	assert.ok(
		reasons.some((reason) => reason.startsWith('token meter blind after')),
		`the replacement names the reason: ${reasons.join(', ')}`,
	);

	// The same counter leaves a reader alone: its meter is not the subject of
	// this guard, and D15 still says only the context limit replaces it.
	const reader = h.rootTools.get('read');
	for (const file of ['a.txt', 'b.txt', 'c.txt']) {
		h.script.push({ toolResult: file });
		await reader.execute({ file_path: file }, { agent: h.root, signal });
	}
	const after = await call(h, 'delegate_io_status', {});
	const readSlots = after.agents[0].workers.filter((worker) => worker.task === 'read');
	// Three reader calls on one slot must not start a second session: the
	// counter is not a reader trigger, only the meter-blind shell guard is.
	assert.ok(
		readSlots.filter((worker) => worker.childId !== null).length === 1,
		'the reader stayed resident on a single slot despite the spent call counter',
	);
}

console.log('delegate-io: shell worker checks passed');
