// Client-bundle harness test for dsh-response-meta.
// Loads lib/client.js under a window stub (no real browser needed), then
// exercises the pure readout math, the apply registration, and a full
// component render with mocked framework hooks.
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

function assert(condition, message) {
	if (!condition) {
		console.error(`FAIL: ${message}`);
		process.exit(1);
	}
}

const here = dirname(fileURLToPath(import.meta.url));
const bundlePath = join(here, "..", "lib", "client.js");
const bundleText = readFileSync(bundlePath, "utf8");

// ── window stub ────────────────────────────────────────────────────────────
let api;
globalThis.window = {
	__ModuleLoader__: {
		load(spec) {
			api = spec.factory((id) => {
				if (id === "react/jsx-runtime") {
					return {
						jsx: (type, props) => ({ type, props }),
						jsxs: (type, props) => ({ type, props }),
						Fragment: Symbol.for("react.fragment")
					};
				}
				if (id === "react") {
					return {
						memo: (component) => component,
						useMemo: (compute) => compute()
					};
				}
				throw new Error(`unexpected require in client bundle: ${id}`);
			});
			return api;
		}
	}
};

// Syntax gate: the bundle must compile as a script.
new Function(bundleText);
await import(pathToFileURL(bundlePath).href);
assert(api !== void 0, "bundle did not register through window.__ModuleLoader__");
assert(typeof api.apply === "function" && typeof api.inject !== "undefined", "bundle must export apply and inject");
assert(api.inject.includes("slots") && api.inject.includes("locale"), "client inject must declare slots and locale");

// ── pure math ──────────────────────────────────────────────────────────────
assert(api.compactNumber(34) === "34", `compactNumber(34), got ${api.compactNumber(34)}`);
assert(api.compactNumber(1234) === "1.2k", `compactNumber(1234), got ${api.compactNumber(1234)}`);
assert(api.compactNumber(12034) === "12k", `compactNumber(12034), got ${api.compactNumber(12034)}`);
assert(api.modelMsOf({ stepStartTime: 1000, firstTokenTime: 20998, completedTime: 21000 }) === 20000, "modelMsOf includes first-token latency");
assert(api.modelMsOf({ stepStartTime: 1000, completedTime: 21000 }) === 20000, "modelMsOf does not require the first token");
for (const stepStartTime of [undefined, null, NaN, Infinity, -1, 21000, 22000]) {
	assert(api.modelMsOf({ stepStartTime, completedTime: 21000 }) === null, `modelMsOf rejects invalid start ${String(stepStartTime)}`);
}
for (const completedTime of [undefined, null, NaN, Infinity, -1, 1000, 0]) {
	assert(api.modelMsOf({ stepStartTime: 1000, completedTime }) === null, `modelMsOf rejects invalid completion ${String(completedTime)}`);
}
assert(api.tokensPerSecond(680, 20000) === 34, "tokensPerSecond 680/20s");
assert(api.tokensPerSecond(null, 20000) === null && api.tokensPerSecond(680, 0) === null, "tokensPerSecond null guards");
for (const invalid of [undefined, NaN, Infinity, -1]) {
	assert(api.tokensPerSecond(invalid, 20000) === null && api.tokensPerSecond(680, invalid) === null, `tokensPerSecond rejects invalid input ${String(invalid)}`);
}
assert(api.tokensPerSecond(Number.MAX_VALUE, Number.MIN_VALUE) === null, "tokensPerSecond omits overflowing rates");
assert(api.reasoningCharsOf([{ kind: "reasoning", text: "abc" }, { kind: "text", text: "x" }]) === 3, "reasoningCharsOf counts reasoning blocks only");
assert(api.outputTokensOf({ outputTokens: 42 }) === 42 && api.outputTokensOf(null) === null, "outputTokensOf guards");

const zh = {
	"queue": "排队与启动 {seconds} 秒",
	"workerFirst": "开始执行至首 token {seconds} 秒",
	"prefill": "处理输入 {count} tok · {seconds} 秒 · {rate} tok/s",
	"decode": "原生生成 {count} tok · {seconds} 秒 · {rate} tok/s",
	"stats": "本步统计",
	"stepRate": "上方速度含本步等待时间。",
	"thinking": "思考 {amount} tok",
	"thinkingChars": "思考 {amount} 字",
	"tokensPerSecond": "{tps} tok/s",
	"tokensPerSecondEstimated": "~{tps} tok/s",
	"clock.md": "{m}月{d}日",
	"clock.ymd": "{y}年{m}月{d}日",
	"ranFor": "用时 {duration}",
	"ttft": "首 token {seconds}秒",
	"duration.seconds": "{seconds}秒",
	"duration.minutes": "{minutes}分{seconds}秒"
};
const t = (key, params = {}) => Object.entries(params).reduce(
	(line, [name, value]) => line.replace(`{${name}}`, String(value)),
	zh[key]
);

const completedAt = new Date(2026, 7, 23, 14, 16, 0, 0).getTime();
const referenceNow = new Date(2026, 7, 23, 15, 0, 0, 0).getTime();
const firstTokenAt = completedAt - 20_000;
const stepStartAt = firstTokenAt - 2_100;
const turnTiming = { startTime: completedAt - 144_000, endTime: completedAt };

const node = {
	kind: "assistant",
	messageId: "m1",
	turn: 3,
	step: 1,
	blocks: [{ kind: "reasoning", text: "repeated".repeat(10) }],
	usage: { outputTokens: 680, reasoningTokens: 400 },
	timing: { stepStartTime: stepStartAt, firstTokenTime: firstTokenAt, completedTime: completedAt }
};

assert(api.formatRunDuration(144_000, t) === "2分24秒", "formatRunDuration mirrors native whole-second formatting");
assert(api.formatLatencySeconds(2_100) === "2.1", "formatLatencySeconds mirrors native sub-ten-second precision");
assert(api.formatMessageClock(completedAt, t, referenceNow) === "14:16", "formatMessageClock keeps today's timestamp compact");

const full = api.deriveReadout(node, "deepseek-v4-flash", t, { turnTiming, now: referenceNow });
assert(full === "deepseek-v4-flash · 思考 400 tok · 31 tok/s · 14:16 · 用时 2分24秒 · 首 token 2.1秒", `full readout, got ${JSON.stringify(full)}`);

// A 35-second wait followed by a 2 ms delivery must not report 175500 tok/s.
const batchedNode = { ...node, usage: { outputTokens: 351 }, timing: { stepStartTime: 1000, firstTokenTime: 36000, completedTime: 36002 } };
const batched = api.deriveReadout(batchedNode, "batched", t, { turnTiming: { startTime: 0, endTime: 221000 } });
assert(batched.split(" · ").includes("10 tok/s"), `batched readout includes TTFT, got ${batched}`);
assert(api.deriveReadout({ ...batchedNode, timing: { ...batchedNode.timing, firstTokenTime: null } }, "batched", t).split(" · ").includes("10 tok/s"), "completed rate survives missing first-token timing");
assert(!api.deriveReadout({ ...batchedNode, timing: { firstTokenTime: 36000, completedTime: 36002 } }, "batched", t, { turnTiming }).includes("tok/s"), "missing step start never falls back to turn timing");

const noTokens = api.deriveReadout({ ...node, usage: undefined }, "deepseek-v4-flash", t, { turnTiming, now: referenceNow });
assert(noTokens === "deepseek-v4-flash · 思考 80 字 · 14:16 · 用时 2分24秒 · 首 token 2.1秒", `chars fallback readout, got ${JSON.stringify(noTokens)}`);

const modelOnly = api.deriveReadout({ ...node, blocks: [], usage: undefined, timing: undefined }, "m", t);
assert(modelOnly === "m", `model-only readout, got ${JSON.stringify(modelOnly)}`);

assert(api.deriveReadout({ ...node, blocks: [], usage: undefined, timing: undefined }, null, t) === null, "no data at all renders nothing");
assert(api.deriveReadout(null, "m", t) === null, "null node renders nothing");
assert(bundleText.includes("[data-turn-tail] [data-slot$=assistant-actions]:has(>[data-dsh-response-meta=complete])~span:last-child{display:none}"), "completed readout must hide only its sibling native assistant clock");

// ── apply registration with a mock client ctx ──────────────────────────────
const registrations = [];
const dictionaries = [];
const injectedKeys = [];
const definitions = [];
const ctx = {
	effect: (fn) => {
		fn();
		return () => {};
	},
	locale: {
		register: (ns, dicts) => dictionaries.push([ns, dicts])
	},
	uiConversation: { events: {
		register: (definition) => {
			definitions.push(definition);
			return () => {};
		}
	} },
	slots: {
		inject: (key, fn) => {
			injectedKeys.push(key);
			fn();
			return () => {};
		},
		register: (options, component) => {
			registrations.push({ options, component });
			return () => {};
		}
	}
};
api.apply(ctx);
assert(api.inject.includes("uiConversation"), "client inject declares the DSH 0.1.2 uiConversation service");
assert(dictionaries.length === 1 && dictionaries[0][0] === "dsh-response-meta", "dictionaries registered under the plugin namespace");
assert(registrations.length === 2, `two slot entries registered, got ${registrations.length}`);
assert(injectedKeys.includes("conversation.chat.assistant-actions") && injectedKeys.includes("conversation.chat.node"), `both slot keys injected, got ${JSON.stringify(injectedKeys)}`);
const stripEntry = registrations.find((entry) => entry.options.name === "conversation.chat.assistant-actions");
const nodeEntry = registrations.find((entry) => entry.options.name === "conversation.chat.node");
assert(stripEntry !== undefined, "assistant-actions entry registered");
assert(stripEntry.options.id === "dsh-response-meta", "entry id is dsh-response-meta");
assert(stripEntry.options.order === 100, "entry order is 100");
assert(nodeEntry !== undefined && nodeEntry.options.key === "dsh-response-meta-aborted", "aborted chat-node entry registered under its key");
assert(definitions.length === 1 && definitions[0].kind === "dsh-response-meta-aborted" && definitions[0].target === "chat", "aborted-step conversation definition registered");
assert(typeof stripEntry.component === "function" && typeof nodeEntry.component === "function", "registered components are functions");

// ── component render with mocked framework hooks ───────────────────────────
const component = stripEntry.component;
const realDateNow = Date.now;
Date.now = () => referenceNow;
let render;
try {
	render = component({
		messageId: "m1",
		useChat: (selector) => selector({ legacy: { nodes: [node], turnTimings: new Map([[3, turnTiming]]) } }),
		useProjection: () => ({ byTurn: { "3": { model: "deepseek-v4-flash" } } }),
		t
	});
} finally {
	Date.now = realDateNow;
}
assert(render !== null && render.type === "span", "component renders a span when data exists");
assert(render.props["data-dsh-response-meta"] === "complete", "completed readout is tagged separately from aborted rows");
assert(render.props.children === "deepseek-v4-flash · 思考 400 tok · 31 tok/s · 14:16 · 用时 2分24秒 · 首 token 2.1秒", `rendered readout, got ${JSON.stringify(render.props.children)}`);

const v3Render = component({
  messageId: "m1",
  useChat: selector => selector({
    legacy: { nodes: [{ ...node, timing: { ...node.timing, firstTokenTime: null } }] },
    nodes: { values: () => [{ kind: "dsh-response-meta-aborted", data: { turn: node.turn, step: node.step, firstTokenTime: node.timing.firstTokenTime } }] },
  }),
  useProjection: () => ({ byTurn: { "3": { model: "deepseek-v4-flash" } } }), t,
});
assert(v3Render.props.children.split(" · ").includes("31 tok/s") && v3Render.props.children.split(" · ").includes("首 token 2.1秒"), "completed V3 readout uses settled stream timing after native transient retirement");

const multiStepRender = component({
	messageId: "m1",
	useChat: selector => selector({
		legacy: { nodes: [
			{ ...node, messageId: "other-step", step: 2, usage: { outputTokens: 10000 }, timing: { stepStartTime: completedAt, completedTime: completedAt + 1000 } },
			batchedNode,
		], turnTimings: new Map([[3, turnTiming]]) },
		nodes: { values: () => [{ kind: "dsh-response-meta-aborted", data: { turn: 3, step: 2, firstTokenTime: 1 } }] },
	}),
	useProjection: () => ({ byTurn: { "3": { model: "batched" } } }), t,
});
assert(multiStepRender.props.children.split(" · ").includes("10 tok/s"), "completed rate uses only the selected message's usage and step duration");
assert(multiStepRender.props.children.includes("首 token 35秒"), "another step's settled timing cannot replace this message's first token");

const blank = component({
	messageId: "m2",
	useChat: () => null,
	useProjection: () => ({ byTurn: {} }),
	t
});
assert(blank === null, "component renders nothing without a node");

const absentModel = component({
	messageId: "m1",
	useChat: (selector) => selector({ legacy: { nodes: [{ ...node, blocks: [], usage: undefined, timing: undefined }] } }),
	useProjection: () => ({ byTurn: {} }),
	t
});
assert(absentModel === null, "component renders nothing when every field is missing");

// ── aborted-step definition fold and node materialization ──────────────────
const definition = api.abortedStepDefinition;
const match = (event) => definition.match(event);
const stepStart = { type: "step/start", seq: 6, time: 1000, data: { turn: 1, step: 1 } };
const reasoningChunk = (text, time) => ({ type: "assistant/chunk", seq: 10, time, data: { turn: 1, step: 1, chunk: { type: "reasoning-delta", index: 0, text } } });
const textChunk = (text, time) => ({ type: "assistant/chunk", seq: 10, time, data: { turn: 1, step: 1, chunk: { type: "text-delta", index: 1, text } } });
const emptyMessage = { type: "assistant/message", seq: 11, time: 21000, data: { turn: 1, step: 1, message: { content: [] } } };
const textMessage = { type: "assistant/message", seq: 11, time: 21000, data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "the answer" }] } } };
const reasoningOnlyMessage = { type: "assistant/message", seq: 11, time: 21000, data: { turn: 1, step: 1, message: { content: [{ type: "reasoning", text: "thinking" }] }, usage: { outputTokens: 40, reasoningTokens: 30 } } };
const stepEnd = { type: "step/end", seq: 14, time: 5000, data: { turn: 1, step: 1 } };

assert(match(stepStart)?.role === "start", "step/start opens the context");
assert(match(reasoningChunk("a", 2000))?.role === "update" && match(stepEnd)?.role === "update", "chunks and step/end update the context");
assert(match({ type: "user/message", data: {} }) === null, "unrelated events decline");

// Fold: aborted step (chunks, no message, step/end) materializes a node with
// accumulated reasoning chars and token timing.
let state = definition.start({}, { event: stepStart });
state = definition.update({ state }, { event: reasoningChunk("hello", 2000) });
state = definition.update({ state }, { event: reasoningChunk(" world", 3000) });
state = definition.update({ state }, { event: stepEnd });
const abortedNode = definition.buildViewNode({ key: "k", kind: definition.kind, id: "1:1", state, start: { location: { kind: "step" } }, matches: [{ location: { kind: "step" } }] });
assert(abortedNode !== null, "aborted step materializes its node");
assert(abortedNode.kind === "dsh-response-meta-aborted" && abortedNode.target === "chat" && abortedNode.anchorSeq === 14, `aborted node shape, got ${JSON.stringify(abortedNode)}`);
assert(abortedNode.data.turn === 1 && abortedNode.data.step === 1 && abortedNode.data.reasoningChars === 11 && abortedNode.data.totalChars === 11, `aborted node data, got ${JSON.stringify(abortedNode.data)}`);
assert(abortedNode.data.firstTokenTime === 2000 && abortedNode.data.lastTokenTime === 3000 && abortedNode.data.outputTokens === null, `aborted node timing, got ${JSON.stringify(abortedNode.data)}`);
assert(abortedNode.data.stepStartTime === 1000, "incremental node retains its matching step start rather than the later step/end time");
assert(abortedNode.visibility === "visible", "aborted node is visible");

// A text-finalized step hides the already-published live row (its answer has
// the strip readout) without withdrawing the stable conversation-node key.
let finalState = definition.start({}, { event: stepStart });
finalState = definition.update({ state: finalState }, { event: reasoningChunk("hi", 2000) });
finalState = definition.update({ state: finalState }, { event: textMessage });
finalState = definition.update({ state: finalState }, { event: stepEnd });
const finalizedNode = definition.buildViewNode({ key: "k", kind: definition.kind, id: "1:1", state: finalState, start: { location: { kind: "step" } }, matches: [] });
assert(finalizedNode !== null && finalizedNode.visibility === "hidden", `text-finalized step hides its live row, got ${JSON.stringify(finalizedNode)}`);

// KINF Auto keeps the request selector, with a model reported by this reply only.
const recipe = "chat-qwen4-35b-a3b-standard-q6-k-llamacpp-mtp";
function autoMessage(model = "auto@auto", actual = recipe, kinfNode) {
	const provider = "kinf-litellm";
	const response = { kind: "pi-ai", version: 2, api: "openai-completions", provider, model,
		responseId: "kinf-21-123", responseModel: actual, stopReason: "stop" };
	if (kinfNode !== undefined) response.kinfNode = kinfNode;
	const source = { kind: "model", provider, model, replayState: { response, blocks: [{ type: "text" }] } };
	const message = { ...textMessage.data.message, id: "m1", role: "assistant", source };
	return { ...textMessage, data: { ...textMessage.data, message, stream: [] } };
}
function renderReceipt(events, model = "auto@auto", overrides = {}) {
	let state = definition.start({}, { event: stepStart });
	for (const event of events) state = definition.update({ state }, { event });
	const settled = definition.buildViewNode({ key: "k", id: "1:1", state, matches: [] });
	const answer = { ...node, turn: 1, step: 1, ...overrides };
	const rendered = component({
		messageId: answer.messageId, t,
		useChat: selector => selector({ legacy: { nodes: [answer] }, nodes: new Map([["k", settled]]) }),
		useProjection: () => ({ byTurn: { [answer.turn]: { model } } }),
	});
	return rendered;
}
function autoSummary(events, model = "auto@auto", overrides = {}) {
	return renderReceipt(events, model, overrides).props.children.split(" · ")[0];
}
for (const selector of ["auto@auto", recipe]) {
	const event = autoMessage(selector, recipe, "windows-3090");
	const timings = { queueMs: 20, serviceTtftMs: 1000, prefillMs: 500, evaluated: 20, decodeMs: 2000, generated: 50 };
	event.data.message.source.replayState.response.kinfTimings = timings;
	const result = renderReceipt([event], selector);
	assert(result.type === "details", "phase details are accessible from the matching reply");
	const [summary, detail] = result.props.children;
	assert(summary.props.children.includes(recipe + "@windows-3090") && !summary.props.children.includes(recipe + " → " + recipe), "explicit label is not repeated");
	const rows = detail.props.children.map(row => row.props.children).join("|");
	assert(rows.includes("0.020") && rows.includes("40.00 tok/s") && rows.includes("25.00 tok/s"), "independent queue, prefill and native generation rates");
	assert(renderReceipt([event], selector, { interrupted: true }).type === "span", "interruption drops metrics");
	assert(renderReceipt([event], selector, { messageId: "other" }).type === "span", "no cross-message statistics");
	assert(api.nativeDetails({ timings }, t).length === 0, "a missing registered node suppresses the details");
	for (const invalid of [-1, 0, Infinity, "bad", null]) {
		const invalidTime = { ...timings, decodeMs: invalid };
		assert(api.nativeDetails({ node: "windows-3090", timings: invalidTime }, t).length === 3, "invalid native counters are omitted");
	}
}
for (const selector of ["auto@auto", "auto@windows-3090"]) {
	const event = autoMessage(selector, recipe, "windows-3090");
	assert(autoSummary([event, stepEnd], selector) === `${selector} → ${recipe}@windows-3090`, "completed Auto replies identify the verified model and node");
	assert(autoSummary([autoMessage(selector), stepEnd], selector) === `${selector} → ${recipe}`, "older messages never infer a node from the selector");
	assert(autoSummary([event], selector, { interrupted: true }) === selector, "interrupted replies hide the route");
	assert(autoSummary([event], selector, { turn: 2 }) === selector, "another turn must not inherit a resolved model");
	assert(autoSummary([event], selector, { step: 2 }) === selector, "another step must not inherit a resolved model");
	assert(autoSummary([event], selector, { messageId: "other" }) === selector, "the readout must belong to this assistant message");
}
const resolved = autoMessage("auto@auto", recipe, "windows-3090");
for (const invalid of [null, "", "auto", "Auto", "1node", "-node", "mac.local", "bad\nnode", "node\n", "a".repeat(64), "<tag>", ["node"], 42]) {
	const event = autoMessage("auto@auto", recipe, invalid);
	assert(autoSummary([resolved, event]) === `auto@auto → ${recipe}`, "invalid nodes retain only the verified model and clear stale suffixes");
}
const remote = autoMessage("auto@auto", recipe, "mac-builder");
assert(autoSummary([remote]) === `auto@auto → ${recipe}@mac-builder`, "the node is specific to each reply");
const mismatch = autoMessage("auto@windows-3090", recipe, "mac-builder");
assert(autoSummary([mismatch], "auto@windows-3090") === `auto@windows-3090 → ${recipe}`, "a mismatched node must not qualify the model");
assert(autoSummary([resolved], "auto@windows-3090") === "auto@windows-3090", "a mismatched selector loses the serving annotation");
for (const type of ["llm/retry", "assistant/attempt"]) {
	assert(autoSummary([resolved, { ...resolved, type }]) === "auto@auto", `${type} clears any serving annotation`);
}
for (const actual of [null, "", "auto@auto", "auto@windows-3090", "openai/gpt", "chat-foo\nbar", "chat-<tag>", "chat-" + "x".repeat(96)]) {
	assert(autoSummary([resolved, autoMessage("auto@auto", actual)]) === "auto@auto", "unverified response models stay hidden");
}
for (const mutate of [
	event => { event.data.interrupted = true; },
	event => { event.data.turn++; },
	event => { event.data.step++; },
	event => { event.data.message.source.provider = "external"; },
	event => { delete event.data.message.source.replayState; },
	event => { delete event.data.message.source.replayState.response.responseId; },
	event => { event.data.message.source.replayState.response.responseId = "external-1"; },
	event => { event.data.message.source.replayState.response.api = "other"; },
	event => { event.data.message.source.replayState.response.model = "auto@elsewhere"; },
	event => { event.data.message.source.replayState.response.provider = "external"; },
	event => { event.data.message.source.replayState.response.stopReason = "error"; },
]) {
	const event = autoMessage("auto@auto", recipe, "windows-3090");
	mutate(event);
	assert(autoSummary([event]) === "auto@auto", "unrelated or failed responses must not identify a serving recipe");
}

// The stop/finalize race: a reasoning-only assistant/message does NOT count
// as a visible answer, so the aborted node still materializes — and now
// carries the message's real usage for a genuine toks/s.
let racedState = definition.start({}, { event: stepStart });
racedState = definition.update({ state: racedState }, { event: reasoningChunk("partial", 1500) });
racedState = definition.update({ state: racedState }, { event: reasoningOnlyMessage });
racedState = definition.update({ state: racedState }, { event: stepEnd });
const racedNode = definition.buildViewNode({ key: "k", kind: definition.kind, id: "1:1", state: racedState, start: { location: { kind: "step" } }, matches: [] });
assert(racedNode !== null && racedNode.data.reasoningChars === 7, `raced reasoning-only final still materializes, got ${JSON.stringify(racedNode)}`);
assert(racedNode.data.outputTokens === 40 && racedNode.data.reasoningTokens === 30 && racedNode.data.messageTime === 21000, `raced node carries usage, got ${JSON.stringify(racedNode.data)}`);

// llm/retry resets accumulated reasoning, timing, and the text-finalized flag.
let retried = definition.start({}, { event: stepStart });
retried = definition.update({ state: retried }, { event: reasoningChunk("discarded", 2000) });
retried = definition.update({ state: retried }, { event: { type: "llm/retry", seq: 9, time: 2500, data: { turn: 1, step: 1 } } });
assert(retried.reasoningChars === 0 && retried.textFinalized === false && retried.firstTokenTime === null, "llm/retry resets the fold");

// A still-open step materializes a visible meta row immediately; streamed
// chunks update it at animation-frame cadence instead of waiting for step/end.
const openState = definition.update({ state: definition.start({}, { event: stepStart }) }, { event: reasoningChunk("partial", 2000) });
const liveNode = definition.buildViewNode({ key: "k", kind: definition.kind, id: "1:1", state: openState, start: { location: { kind: "step" } }, matches: [] });
assert(liveNode !== null && liveNode.visibility === "visible" && liveNode.data.status === "running", `open step must publish live meta, got ${JSON.stringify(liveNode)}`);
assert(liveNode.anchorSeq === 10 && liveNode.data.reasoningChars === 7, `live meta must follow the latest streamed chunk, got ${JSON.stringify(liveNode)}`);
assert(definition.publication({ event: reasoningChunk("next", 2500) }) === "animation-frame", "streamed meta updates publish once per animation frame");

// V3 replaces durable chunk rows with transient live chunks and packed settlements.
const nativeChunk = { ...reasoningChunk("thinking", 2000), type: "assistant/live-chunk" };
assert(definition.match(nativeChunk)?.id === "1:1", "V3 live chunks update the existing step");
const nativeLive = definition.update({ state: definition.start({}, { event: stepStart }) }, { event: nativeChunk });
assert(nativeLive.reasoningChars === 8 && nativeLive.firstTokenTime === 2000, "V3 live reasoning contributes text and timing");
assert(definition.publication({ event: nativeChunk }) === "animation-frame", "V3 live chunks preserve frame cadence");
const nativeAttempt = { type: "assistant/attempt", seq: 12, time: 5000, data: {
  turn: 1, step: 1, stream: [
    { type: "reasoning-chunks", index: 0, time0: 2000, dt: [1000], texts: ["thinking", " done"] },
    { type: "text-chunks", index: 1, time0: 4000, dt: [], texts: ["partial"] },
    { type: "chunk", time: 4500, chunk: { type: "usage", usage: { outputTokens: 20 } } },
  ],
} };
assert(definition.match(nativeAttempt)?.id === "1:1", "V3 interrupted attempts update the step");
const restoredAttempt = definition.update({ state: definition.start({}, { event: stepStart }) }, { event: nativeAttempt });
const settledAttempt = definition.update({ state: nativeLive }, { event: nativeAttempt });
assert(restoredAttempt.reasoningChars === 13 && restoredAttempt.totalChars === 20, "cold V3 attempts retain packed reasoning and text");
assert(settledAttempt.reasoningChars === 13 && settledAttempt.totalChars === 20, "settlement replaces transient counts without double counting");
assert(restoredAttempt.firstTokenTime === 2000 && restoredAttempt.lastTokenTime === 4000 && restoredAttempt.usage.outputTokens === 20, "packed attempt timing and provider usage survive cold reads");

// ── aborted-node component render with mocked framework hooks ──────────────
const abortedComponent = nodeEntry.component;
// The same keyed row is live before completion, distinguished semantically
// while reusing the incremental readout math.
const liveRender = abortedComponent({
	node: { data: { status: "running", turn: 5, step: 1, stepStartTime: 0, reasoningChars: 80, totalChars: 80, outputTokens: null, reasoningTokens: null, firstTokenTime: 1000, lastTokenTime: 5000, messageTime: null } },
	useProjection: () => ({ byTurn: { "5": { model: "deepseek-v4-pro" } } }),
	t
});
assert(liveRender !== null && liveRender.props["data-dsh-response-meta"] === "live", `running component must expose the live marker, got ${JSON.stringify(liveRender)}`);
assert(liveRender.props.children.props.children === "deepseek-v4-pro · 思考 80 字 · ~4 tok/s", `live readout, got ${JSON.stringify(liveRender.props.children.props.children)}`);

// Chunked abort without usage: estimated reasoning toks/s (80 chars / 4 = 20
// tokens over the 5s model phase = 4 tok/s), shown with the ~ marker.
const abortedRender = abortedComponent({
	node: { data: { status: "aborted", turn: 5, step: 1, stepStartTime: 0, reasoningChars: 80, totalChars: 80, outputTokens: null, reasoningTokens: null, firstTokenTime: 1000, lastTokenTime: 5000, messageTime: null } },
	useProjection: () => ({ byTurn: { "5": { model: "deepseek-v4-pro" } } }),
	t
});
assert(abortedRender !== null && abortedRender.type === "div", "aborted component renders a row");
assert(abortedRender.props["data-dsh-response-meta"] === "aborted", "aborted readout tagged");
assert(abortedRender.props.children.props.children === "deepseek-v4-pro · 思考 80 字 · ~4 tok/s", `estimated aborted readout, got ${JSON.stringify(abortedRender.props.children.props.children)}`);

// Finalization race: real provider usage → real toks/s (40 tokens over 20s).
const racedRender = abortedComponent({
	node: { data: { turn: 5, step: 1, stepStartTime: 1000, reasoningChars: 7, totalChars: 7, outputTokens: 40, reasoningTokens: 30, firstTokenTime: 1000, lastTokenTime: 1500, messageTime: 21000 } },
	useProjection: () => ({ byTurn: { "5": { model: "deepseek-v4-pro" } } }),
	t
});
assert(racedRender.props.children.props.children === "deepseek-v4-pro · 思考 30 tok · 2 tok/s", `raced readout, got ${JSON.stringify(racedRender.props.children.props.children)}`);

const partialData = { turn: 5, step: 1, stepStartTime: 1000, reasoningChars: 1404, totalChars: 1404, outputTokens: 351, firstTokenTime: 36000, lastTokenTime: 36002, messageTime: 36002 };
assert(api.abortedReadout(partialData, {}, t).split(" · ").includes("10 tok/s"), "interrupted provider rate includes TTFT");
assert(api.abortedReadout({ ...partialData, firstTokenTime: null }, {}, t).split(" · ").includes("10 tok/s"), "interrupted provider rate does not require first-token timing");
assert(api.abortedReadout({ ...partialData, outputTokens: null, messageTime: null, firstTokenTime: null }, {}, t).split(" · ").includes("~10 tok/s"), "live estimated rate includes the full observed model phase");
assert(api.abortedReadout({ ...partialData, outputTokens: null, lastTokenTime: 36000, messageTime: 71200 }, {}, t).split(" · ").includes("~5 tok/s"), "settled estimates include the remainder of the model phase");
for (const stepStartTime of [undefined, null, NaN, Infinity, 36002, 37000]) {
	for (const outputTokens of [351, null]) {
		assert(!api.abortedReadout({ ...partialData, stepStartTime, outputTokens }, {}, t).includes("tok/s"), `incremental rate omits invalid phase ${String(stepStartTime)}`);
	}
}
for (const messageTime of [null, NaN, Infinity, 1000, 0]) {
	assert(!api.abortedReadout({ ...partialData, messageTime }, {}, t).includes("tok/s"), "provider usage with invalid completion never falls back to an estimated token-span rate");
}

// Stop before the first token: model-only line still renders.
const earlyStop = abortedComponent({
	node: { data: { turn: 5, step: 1, reasoningChars: 0, totalChars: 0, outputTokens: null, reasoningTokens: null, firstTokenTime: null, lastTokenTime: null, messageTime: null } },
	useProjection: () => ({ byTurn: { "5": { model: "deepseek-v4-pro" } } }),
	t
});
assert(earlyStop !== null && earlyStop.props.children.props.children === "deepseek-v4-pro", `early-stop readout, got ${JSON.stringify(earlyStop?.props?.children?.props?.children)}`);

const abortedBlank = abortedComponent({
	node: { data: { turn: 5, step: 1, reasoningChars: 0, totalChars: 0, outputTokens: null, reasoningTokens: null, firstTokenTime: null, lastTokenTime: null, messageTime: null } },
	useProjection: () => ({ byTurn: {} }),
	t
});
assert(abortedBlank === null, "aborted component renders nothing without model or reasoning");

console.log("client bundle OK");
