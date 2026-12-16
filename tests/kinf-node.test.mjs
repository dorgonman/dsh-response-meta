import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "../lib/index.js";

const model = "chat-test";
const provider = "kinf-litellm";
const id = "kinf-12-35";
const instance = "fixture";
const host = { node_id: "physical", host_generation: "generation", mode: "mservice", instance };
const node = { node_id: host.node_id, authorized: true, local: true, enrollment: "registered",
	registered_name: "test-box", instances: [{ mode: host.mode, instance }] };

function observed() {
	return { schema: "kinf.host-observation.v1", complete: true, host: { ...host }, jobs: [{
		id, request_id: id, state: "completed", generation_complete: true, delivery_state: "delivered",
		model, accepted_at_unix_ms: Date.now(),
		served_identity: { ...host, logical_model: model, serving_variant_id: model },
	}] };
}

async function setup(t, nodes = [node]) {
	const dir = await mkdtemp(join(tmpdir(), "meta-node-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const registry = join(dir, "registry.json");
	const data = JSON.stringify({ schema: "kinf.snapshot-registry.v1", nodes });
	await writeFile(registry, data);
	const registrySha256 = createHash("sha256").update(data).digest("hex");
	const calls = [];
	const fixture = { respond: () => observed() };
	const server = createServer((request, response) => {
		calls.push({ method: request.method, path: request.url, auth: request.headers.authorization });
		const payload = fixture.respond();
		if (payload === null) return;
		response.end(JSON.stringify(payload));
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	let stream;
	apply({
		sessionProjections: { register() {} },
		on(event, callback) { assert.equal(event, "llm/stream"); stream = callback; },
	}, { kinfObservation: { port: server.address().port, registry, registrySha256, instance } });
	assert.equal(typeof stream, "function");
	async function run(selector = "auto@auto", overrides = {}) {
		const request = { provider, model: selector };
		const response = Object.freeze({ ...request, api: "openai-completions", kind: "pi-ai", version: 2,
			responseModel: model, responseId: id, stopReason: "stop", ...overrides });
		const finish = Object.freeze({ type: "finish", reason: { kind: "stop" }, replayState: { response, blocks: [] } });
		let attempts = 0;
		const delta = { type: "text-delta", text: "hi" };
		const result = await Array.fromAsync(stream(request, async function* () { attempts++; yield delta; yield finish; }));
		assert.equal(attempts, 1);
		assert.equal(result.length, 2);
		assert.equal(result[0], delta);
		assert.equal(result[1].replayState.response.responseModel, response.responseModel);
		assert.equal(result[1].replayState.response.model, response.model);
		return result[1].replayState.response.kinfNode;
	}
	return Object.assign(fixture, { run, calls, registry });
}

test("both Auto selectors retain the delivered node, independent of the currently loaded model", async t => {
	const f = await setup(t);
	f.respond = () => { const data = observed(); data.host.logical_model = "chat-other"; return data; };
	assert.equal(await f.run(), "test-box");
	assert.equal(await f.run("auto@test-box"), "test-box");
	assert.deepEqual(f.calls, Array(2).fill({ method: "GET", path: "/v1/observations", auth: undefined }));
	assert.equal(await f.run("auto@elsewhere"), undefined);
	await writeFile(f.registry, JSON.stringify({ schema: "kinf.snapshot-registry.v1", nodes: [{ ...node, registered_name: "renamed" }] }));
	assert.equal(await f.run(), undefined);
});

test("explicit measured replies require the exact ID and a registered node", async t => {
	const f = await setup(t);
	const kinfTimings = { queueMs: 237, serviceTtftMs: 410 };
	assert.equal(await f.run(model, { kinfTimings }), "test-box");
	assert.equal(await f.run("chat-elsewhere", { kinfTimings }), undefined);
	assert.equal(f.calls.length, 1);
});

test("unmeasured direct and incomplete replies do not trigger a lookup", async t => {
	const f = await setup(t);
	assert.equal(await f.run(model), undefined);
	for (const invalid of [{ responseId: "wrong" }, { stopReason: "error" }, { provider: "other" },
		{ responseModel: undefined }, { responseModel: "chat-bad@auto" }, { model: "auto@elsewhere" }])
		assert.equal(await f.run("auto@auto", invalid), undefined);
	assert.equal(f.calls.length, 0);
});

test("stale, mismatched or unverifiable receipts keep the reply without a node", async t => {
	const f = await setup(t);
	for (const mutate of [
		(o, j) => { j.id = "other"; }, (o, j) => { j.request_id = "other"; },
		(o, j) => { j.delivery_state = "pending"; }, (o, j) => { j.state = "running"; },
		(o, j) => { j.generation_complete = false; }, (o, j) => { j.accepted_at_unix_ms = 1; },
		(o, j) => { j.served_identity.host_generation = "other"; }, (o, j) => { j.served_identity.node_id = "other"; },
		(o, j) => { j.served_identity.serving_variant_id = "chat-other"; }, (o, j) => { j.model = "chat-other"; },
		(o, j) => { o.jobs.push(j); }, o => { o.complete = false; }, o => { o.host.instance = "other"; },
	]) {
		f.respond = () => { const o = observed(); mutate(o, o.jobs[0]); return o; };
		assert.equal(await f.run("auto@auto", { kinfNode: "spoofed" }), undefined);
	}
	f.respond = () => null;
	assert.equal(await f.run(), undefined);
});

test("unregistered, ambiguous and unauthorized memberships never label a reply", async t => {
	for (const nodes of [[node, node], [{ ...node, authorized: false }], [{ ...node, local: false }],
		[{ ...node, registered_name: "auto" }], [{ ...node, registered_name: "unsafe@node" }],
		[{ ...node, node_id: "other" }], [{ ...node, instances: [] }]]) {
		const f = await setup(t, nodes);
		assert.equal(await f.run(), undefined);
	}
});

test("observation is opt-in and only accepts an explicit local binding", () => {
	const ctx = { sessionProjections: { register() {} }, on() { assert.fail("unexpected hook"); } };
	apply(ctx);
	const config = { port: 1234, instance, registry: join(tmpdir(), "registry.json"), registrySha256: "0".repeat(64) };
	for (const invalid of [{ port: 0 }, { port: "80/path" }, { instance: "bad header" },
		{ registry: "registry.json" }, { registry: "//remote/path" }, { registrySha256: "abc" }]) {
		assert.throws(() => apply(ctx, { kinfObservation: { ...config, ...invalid } }), /invalid kinfObservation/);
	}
});
