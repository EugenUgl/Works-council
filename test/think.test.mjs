// Offline checks for the thinking worker: `delegate_think` and the escalate
// hint. The stub worker scripts its answer per call; it never calls tools,
// because the thinker has none and asks its caller instead.
import assert from 'node:assert/strict';
import { apply, parseThinkReply } from '../index.js';

/** Build a stub Host context with scripted worker answers. */
function harness(config) {
	const handlers = new Map();
	const globalTools = new Map();
	const rootTools = new Map();
	const calls = { workerPrompts: [], children: [], activations: 0, sends: 0 };
	const script = [];
	const activations = [];
	let childSeq = 0;

	const realRead = {
		name: 'read',
		description: 'Read a file.',
		parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
		output: {
			schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
			render: (_args, value) => [{ type: 'text', text: value.text }],
		},
		async execute(args) {
			if (config.failRead === true) throw new Error(`cannot read ${args.file_path}: denied`);
			return { text: `direct:${args.file_path}` };
		},
	};

	/** Emit one worker answer and settle its turn. */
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
		if (entry.answer !== undefined) {
			emit({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: entry.answer }] } } });
		}
		emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
	}

	const ctx = {
		logger: { info() {}, warn() {} },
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
			register(tool) {
				globalTools.set(tool.name, tool);
				return () => globalTools.delete(tool.name);
			},
			get(name) {
				return name === 'read' ? realRead : undefined;
			},
		},
		agents: { list: () => [root] },
		subagents: {
			async startActivation(request) {
				calls.activations += 1;
				childSeq += 1;
				const childId = `child-${childSeq}`;
				calls.children.push(childId);
				activations.push(request);
				if (config.escalateDelegation === true) {
					return {
						childId,
						messageId: 'm',
						result: Promise.reject(new Error('worker unavailable')),
						dispose: async () => {},
					};
				}
				const result = new Promise((resolve) => {
					setImmediate(() => {
						try {
							runTurn(childId, request.prompt[0].text);
						} finally {
							resolve({ stopReason: 'completed' });
						}
					});
				});
				return { childId, messageId: 'm', result, dispose: async () => {} };
			},
			async sendMessage(_sender, childId, content) {
				calls.sends += 1;
				runTurn(childId, content[0].text);
				return 'm';
			},
			interrupt() {},
			async drainChildren() {},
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
		model: { current: () => ({ provider: 'main', model: 'main-model', reasoningEffort: 'off' }) },
	};

	apply(ctx, {
		readEnabled: true,
		webEnabled: false,
		writeEnabled: false,
		thinkEnabled: true,
		thinkProvider: '',
		thinkModel: '',
		thinkReasoningEffort: 'high',
		thinkMaxTurns: 2,
		thinkEscalateAfter: 2,
		fallbackToDirect: true,
		...config,
	});

	/**
	 * Deliver one step decision to every pre-step listener, as the loop does.
	 *
	 * `payload` is a parameter, not a constant: the Host decides its shape, and
	 * the plugin must survive a build that sends no `agent` field at all.
	 */
	async function prestep(decision, payload = { agent: root }) {
		let current = decision;
		for (const listener of handlers.get('agent/pre-step') ?? []) {
			current = await listener(payload, async () => current);
		}
		return current;
	}

	return { root, rootTools, globalTools, calls, script, activations, prestep };
}

/** Run one global tool as the root agent. */
function call(h, name, args) {
	return h.globalTools.get(name).execute(args, { agent: h.root, signal: new AbortController().signal });
}

/** Live counters of the tracked root. */
async function status(h) {
	return (await call(h, 'delegate_io_status', {})).agents[0];
}

const decision = (diagnosis, nextStep) => JSON.stringify({ diagnosis, nextStep, evidence: ['the exact error'], risks: ['none'], confidence: 'high' });

// --- pure parser ------------------------------------------------------------

assert.deepEqual(parseThinkReply('{"diagnosis":"fix it","nextStep":"retry"}'), { diagnosis: 'fix it', nextStep: 'retry' });
assert.deepEqual(parseThinkReply('```json\n{"need":"the whole stack trace"}\n```'), { need: 'the whole stack trace' });
assert.equal(parseThinkReply('{"need":"a","diagnosis":"b"}'), undefined, 'a reply cannot ask and decide at once');
assert.equal(parseThinkReply('{"diagnosis":""}'), undefined, 'an empty diagnosis is not a decision');
assert.equal(parseThinkReply('I think you should retry'), undefined, 'prose is not a decision');
assert.equal(parseThinkReply(undefined), undefined);

// --- the tool ---------------------------------------------------------------

// 1. A decision reaches the caller as text, without any tool call from the worker.
{
	const h = harness({});
	h.script.push({ answer: decision('the retry loop never resets', 'reset the counter after a success') });
	const result = await call(h, 'delegate_think', { question: 'why does it loop?', evidence: 'exit 1 twice' });
	assert.match(result.text, /^delegate-io think: why does it loop\?\n/);
	assert.match(result.text, /diagnosis: the retry loop never resets/);
	assert.match(result.text, /next step: reset the counter after a success/);
	assert.equal(h.calls.activations, 1, 'the worker ran in its own spawned session');
	const live = await status(h);
	assert.equal(live.thought, 1);
	assert.equal(live.thinkFailed, 0);
}

// 2. The thinker carries its own effort, not the main agent's `off` route.
{
	const h = harness({ thinkProvider: 'thinker-provider', thinkModel: 'thinker-model' });
	h.script.push({ answer: decision('decided', 'act') });
	await call(h, 'delegate_think', { question: 'q', evidence: 'e' });
	const options = h.activations[0].agentOptions;
	assert.equal(options.provider, 'thinker-provider');
	assert.equal(options.model, 'thinker-model');
	assert.equal(options.reasoningEffort, 'high', 'the thinker reasons even though the main agent does not');
}

// 3. An empty route inherits the main agent's provider and model but keeps `high`.
{
	const h = harness({});
	h.script.push({ answer: decision('decided', 'act') });
	await call(h, 'delegate_think', { question: 'q', evidence: 'e' });
	const options = h.activations[0].agentOptions;
	assert.equal(options.provider, 'main');
	assert.equal(options.model, 'main-model');
	assert.equal(options.reasoningEffort, 'high', 'inheriting the route must not inherit `off`');
}

// 4. A question comes back as the result and never as a silent retry.
{
	const h = harness({});
	h.script.push({ answer: '{"need":"the full stack trace"}' });
	const result = await call(h, 'delegate_think', { question: 'q', evidence: 'e' });
	assert.match(result.text, /the thinker needs one fact before deciding: the full stack trace/);
	assert.match(result.text, /call delegate_think again/);
	assert.equal(h.calls.sends, 0, 'the caller is never messaged mid-call');
	assert.equal((await status(h)).thinkAsks, 1);
}

// 5. A reply with no usable object fails loudly instead of passing prose on.
{
	const h = harness({});
	h.script.push({ answer: 'I would try restarting the service.' });
	await assert.rejects(call(h, 'delegate_think', { question: 'q', evidence: 'e' }), /without a valid decision object/);
	assert.equal((await status(h)).thinkFailed, 1);
}

// 6. The switch and the caller check both refuse.
{
	const h = harness({ thinkEnabled: false });
	await assert.rejects(call(h, 'delegate_think', { question: 'q', evidence: 'e' }), /thinking worker is switched off/);
}
{
	const h = harness({});
	await assert.rejects(
		h.globalTools.get('delegate_think').execute({ question: 'q', evidence: 'e' }, { agent: { id: 'child' }, signal: new AbortController().signal }),
		/available to the main agent only/,
	);
}

// 7. The rounds budget is stated in the prompt the worker receives.
{
	const h = harness({ thinkMaxTurns: 1 });
	h.script.push({ answer: decision('decided', 'act') });
	await call(h, 'delegate_think', { question: 'q', evidence: 'e' });
	assert.match(h.calls.workerPrompts[0], /You may ask at most 1 time/);
}
{
	const h = harness({ thinkMaxTurns: 0 });
	h.script.push({ answer: decision('decided', 'act') });
	await call(h, 'delegate_think', { question: 'q', evidence: 'e' });
	assert.match(h.calls.workerPrompts[0], /You may not ask anything/);
}

// --- escalate gate ----------------------------------------------------------

// 8. The hint rides a settled result, and only once the tool has failed enough
//    times in a row. The stub therefore fails the delegation but not the direct
//    call: the direct call is what the caller receives.
{
	const h = harness({ escalateDelegation: true, thinkEnabled: true, thinkEscalateAfter: 2 });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	const first = await shadow.execute({ file_path: 'a.txt' }, exec);
	assert.equal(first.text, 'direct:a.txt', 'the first failure carries no hint and keeps the tool shape');
	const second = await shadow.execute({ file_path: 'a.txt' }, exec);
	assert.match(second['delegate-io'].text, /"read" has failed 2 times in a row/);
	assert.match(second['delegate-io'].text, /this is the point for delegate_think/);
}

// 8a. Regression: with the thinker switched off the hint must say so instead of
//     recommending a tool the model does not have. The shipped profile has
//     `thinkEnabled: false`, and the old wording ("delegate_think is available")
//     was false in exactly that configuration — the model was told about a tool
//     it could not call, which is how a long investigation went by without ever
//     asking the thinker.
{
	const h = harness({ escalateDelegation: true, thinkEnabled: false, thinkEscalateAfter: 2 });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	await shadow.execute({ file_path: 'a.txt' }, exec);
	const second = await shadow.execute({ file_path: 'a.txt' }, exec);
	const text = second['delegate-io'].text;
	assert.match(text, /"read" has failed 2 times in a row/);
	assert.match(text, /delegate_think would decide this, but the thinking worker is switched off/);
	assert.doesNotMatch(text, /is available/, 'a disabled thinker is never advertised as available');
}

// 8b. The attempt budget: when failures keep happening while the per-tool
//     counter stays low, the hint must fire anyway — the case the thinker
//     exists for (several different hypotheses, each failing differently).
{
	const h = harness({ escalateDelegation: true, thinkEnabled: true, thinkEscalateAfter: 5 });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	let hinted = '';
	for (let index = 0; index < 4; index += 1) {
		// One failure at a time, then a success resets the per-tool count while the
		// overall attempt count keeps its record across the run.
		const result = await shadow.execute({ file_path: `f${index}.txt` }, exec);
		if (String(result?.['delegate-io']?.text ?? '').includes('different errors')) hinted = result['delegate-io'].text;
	}
	assert.match(hinted, /delegated calls have failed with different errors/);
	assert.match(hinted, /this is the point for delegate_think/);
}

// 8c. The description must name what the model can see. The old text asked it
//     to notice that "reasoning is the bottleneck" — invisible to an agent
//     running with `reasoningEffort: off` — and closed with "do not use it for
//     routine steps", which read as a ban on a long stretch that was really
//     stuck: fifteen variants of one command, every call succeeding. The stats
//     behind this case: 1180 telemetry lines and 4 thinker calls across the
//     session logs, and zero escalation hints on the day the work stalled.
//     Reverting the text brings back a tool that only invites itself after
//     formal failures (D31).
{
	const h = harness({});
	const tool = h.globalTools.get('delegate_think');
	assert.match(tool.description, /A successful call is not proof of progress/);
	assert.match(tool.description, /three or more times with variations/);
	assert.ok(!/reasoning is the bottleneck/.test(tool.description), 'an agent with reasoningEffort off cannot observe that condition');
	assert.match(tool.parameters.properties.question.description, /not the history of how you got here/);
	assert.match(tool.parameters.properties.evidence.description, /differ only in quoting, paths or formatting/);
}

// 8d. Three repeats are the cap, and calling the thinker clears it (D33).
//     The failure budgets are blind here: eight identical `git add` runs in one
//     live session failed nothing, climbed to 15 repeats in the visible
//     telemetry, and never escalated. The third repeat is tolerated; the next
//     result must say it is time to call the thinker. A thinker call ends the
//     streak, so the counter starts from zero again.
{
	const h = harness({ thinkEnabled: true, thinkEscalateAfter: 2 });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	const text = async () => (await shadow.execute({ file_path: 'same.txt' }, exec))['delegate-io'].text;

	h.script.push({ toolResult: 'nothing new' }, { toolResult: 'nothing new' }, { toolResult: 'nothing new' });
	assert.ok(!(await text()).includes('repeated'), 'the first call is not a repeat');
	assert.ok(!(await text()).includes('repeated'), 'one repeat is not enough');
	assert.ok(!(await text()).includes('repeated'), 'two repeats are still tolerated');

	h.script.push({ toolResult: 'nothing new' });
	const hinted = await text();
	assert.match(hinted, /the same call has been repeated 3 times this turn/, 'the third repeat is the cap');

	// One hint per streak: the condition stays true, the nag does not.
	h.script.push({ toolResult: 'nothing new' });
	assert.ok(!(await text()).includes('repeated'), 'the hint is not repeated on every later call');

	// The escalation that was asked for resets the streak.
	h.script.push({ answer: decision('stop repeating', 'change approach') });
	await call(h, 'delegate_think', { question: 'q', evidence: 'e' });

	h.script.push({ toolResult: 'nothing new' });
	assert.ok(!(await text()).includes('repeated'), 'a thinker call clears the repeat counter');
}

// 8e. Different probes, one answer: the "no new fact" trigger (D34).
//     The repeat budget counts identical arguments, so it is blind to the shape
//     that actually stalled a live session — `git add`, `Set-Content` in the
//     temp directory and a copy into the profile, three different argument
//     lists, one and the same verdict. Nothing failed and nothing repeated, yet
//     the conclusion had stopped moving. Three calls returning the same result
//     must escalate; a thinker call ends the streak.
{
	const h = harness({ thinkEnabled: true });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	/** One call with a fresh argument list, scripted to return the same text. */
	const probe = async (path) => {
		h.script.push({ toolResult: 'permission denied' });
		const result = await shadow.execute({ file_path: path }, exec);
		return result['delegate-io'].text;
	};

	assert.ok(!(await probe('a.txt')).includes('same result'), 'the first result has nothing to compare with');
	assert.ok(!(await probe('b.txt')).includes('same result'), 'one repeat of the answer is tolerated');
	assert.ok(!(await probe('c.txt')).includes('same result'), 'two are still tolerated');

	const hinted = await probe('d.txt');
	assert.match(hinted, /returned the same result — the probe changed, the answer did not/, 'a different probe with the same answer is the signal');

	// One hint per streak, then the escalation resets it.
	assert.ok(!(await probe('e.txt')).includes('same result'), 'the hint is not repeated on every later call');
	h.script.push({ answer: decision('the frame is wrong', 'question the assumption') });
	await call(h, 'delegate_think', { question: 'q', evidence: 'e' });
	assert.ok(!(await probe('f.txt')).includes('same result'), 'a thinker call clears the no-progress streak');
}

// 9. A success resets the count, so the hint is not a permanent nag.
{
	const h = harness({ thinkEscalateAfter: 2 });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	h.script.push({ toolResult: 'a real answer' });
	const ok = await shadow.execute({ file_path: 'a.txt' }, exec);
	assert.equal(ok['delegate-io'].text, 'a real answer', 'a delegated success is returned whole');
}

// 10. A zero threshold switches the hint off entirely, on all three triggers.
{
	const h = harness({ escalateDelegation: true, thinkEnabled: true, thinkEscalateAfter: 0 });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	for (let index = 0; index < 5; index += 1) {
		const result = await shadow.execute({ file_path: 'a.txt' }, exec);
		assert.ok(!String(result?.['delegate-io']?.text ?? '').includes('delegate_think'), 'a zero threshold never hints');
	}
}


// 11. The post-step telemetry reaches the model through the real `apply()`.
//     The counters are fed by the delegated calls themselves, so the line
//     reports what the main agent cannot see from one tool result (D26).
{
	const h = harness({ thinkEnabled: true, thinkPostSummary: true });
	h.script.push({ toolResult: 'file a' }, { toolResult: 'file b' }, { toolResult: 'file c' });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	const userBatch = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the files.' }] };
	// The opening step of a turn carries no line: nothing has happened yet.
	const opened = await h.prestep({ kind: 'enter', messages: [userBatch] });
	assert.deepEqual(opened.messages, [userBatch], 'the opening step is untouched');
	await shadow.execute({ file_path: 'a.txt' }, exec);
	await shadow.execute({ file_path: 'b.txt' }, exec);
	// The same path twice in a row on purpose: that is the loop the model
	// cannot see from a single tool result.
	await shadow.execute({ file_path: 'b.txt' }, exec);
	const after = await h.prestep({ kind: 'enter', messages: [] });
	assert.equal(after.kind, 'enter', 'the step is never refused');
	assert.equal(after.messages.length, 1, 'the post-step carries one line');
	const text = after.messages[0].content[0].text;
	assert.match(text, /^\[delegate-io: /);
	// The line is appended to the session as a `user/message`: the Host rejects
	// an unidentified message and the write failure made the session unloadable
	// (D27), so identity travels with the line even through the real `apply()`.
	assert.match(after.messages[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'the line is an identified message');
	assert.match(text, /3 delegated calls/, 'every call is counted');
	assert.match(text, /0 failures/, 'a healthy turn says so');
	assert.match(text, /1 repeat of the same arguments/, 'the a.txt repeat is visible');
	assert.doesNotMatch(text, /delegate_think|you should/i, 'the line never advises');
}

// 12. Thinking about it is still the model's job: the line rides along, and
//     it disappears when either switch is off.
{
	const h = harness({ thinkEnabled: true, thinkPostSummary: false });
	h.script.push({ toolResult: 'file a' });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	await shadow.execute({ file_path: 'a.txt' }, exec);
	const after = await h.prestep({ kind: 'enter', messages: [] });
	assert.deepEqual(after.messages, [], 'the summary switch turns the line off');
}

// 13. With the thinker switched off no line is shown: a line would invite the
//     model to a tool it does not have (D16).
{
	const h = harness({ thinkEnabled: false, thinkPostSummary: true });
	h.script.push({ toolResult: 'file a' });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	await shadow.execute({ file_path: 'a.txt' }, exec);
	const after = await h.prestep({ kind: 'enter', messages: [] });
	assert.deepEqual(after.messages, [], 'no line while the thinker is off');
}


// 14. The regression that broke delegation in the deployed build: the Host's
//     `agent/pre-step` payload has no `agent`, and the hook read
//     `payload.agent.id`, so every step threw
//     "Cannot read properties of undefined (reading 'id')" before a single
//     request was made. The hook must never assume that field.
{
	const h = harness({ thinkEnabled: true, thinkPostSummary: true });
	h.script.push({ toolResult: 'file a' });
	const shadow = h.rootTools.get('read');
	const exec = { agent: h.root, signal: new AbortController().signal };
	// The decisive shape: no `agent` anywhere in the payload.
	const bare = { kind: 'enter' };
	const opened = await h.prestep({ kind: 'enter', messages: [] }, bare);
	assert.equal(opened.kind, 'enter', 'a payload without `agent` must not crash the step');
	await shadow.execute({ file_path: 'a.txt' }, exec);
	const after = await h.prestep({ kind: 'enter', messages: [] }, bare);
	assert.equal(after.kind, 'enter', 'the post-step still runs');
	assert.equal(after.messages.length, 1, 'the single tracked root still gets its telemetry');
	assert.match(after.messages[0].content[0].text, /1 delegated call/);
}

// 15. Same, when the payload is missing altogether.
{
	const h = harness({ thinkEnabled: true, thinkPostSummary: true });
	const after = await h.prestep({ kind: 'enter', messages: [] }, undefined);
	assert.equal(after.kind, 'enter', 'an absent payload is not a failure either');
}

console.log('delegate-io: thinking worker checks passed');
