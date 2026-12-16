// Match the completed stream to its own terminal job, then map its physical ID
// through the deployment's pinned registry. No provider secret or polling.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

const auto = /^auto@[a-z][a-z0-9-]{0,62}$/;
const registered = /^[a-z][a-z0-9-]{0,62}$/;
const maxBytes = 4 * 1024 * 1024;

async function registeredName(config, physical, signal) {
	const file = await open(config.registry, "r");
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > 65536) return;
		const bytes = await file.readFile({ signal });
		if (createHash("sha256").update(bytes).digest("hex") !== config.registrySha256) return;
		const registry = JSON.parse(bytes.toString("utf8"));
		if (registry?.schema !== "kinf.snapshot-registry.v1" || !Array.isArray(registry.nodes)) return;
		const matches = registry.nodes.filter(n => n?.node_id === physical);
		const node = matches[0];
		const name = node?.registered_name;
		if (matches.length !== 1 || typeof name !== "string" || !registered.test(name) || name === "auto"
			|| registry.nodes.filter(n => n?.registered_name === name).length !== 1
			|| node.local !== true || node.enrollment !== "registered" || node.authorized !== true
			|| !Array.isArray(node.instances)
			|| node.instances.filter(i => i?.mode === "mservice" && i.instance === config.instance).length !== 1) return;
		return name;
	} finally {
		await file.close();
	}
}

async function observedNode(config, response, started, signal) {
	const reply = await fetch(`http://127.0.0.1:${config.port}/v1/observations`, {
		redirect: "error", signal,
		headers: { "X-Kinf-Mode": "mservice", "X-Kinf-Instance": config.instance },
	});
	if (reply.status !== 200 || !reply.body || Number(reply.headers.get("content-length")) > maxBytes) {
		await reply.body?.cancel();
		return;
	}
	let size = 0;
	const buffers = [];
	for await (const bytes of reply.body) {
		size += bytes.length;
		if (size > maxBytes) return;
		buffers.push(bytes);
	}
	const observation = JSON.parse(Buffer.concat(buffers).toString("utf8"));
	const host = observation?.host;
	if (observation?.schema !== "kinf.host-observation.v1" || observation.complete !== true
		|| host?.mode !== "mservice" || host.instance !== config.instance
		|| typeof host.host_generation !== "string" || !host.host_generation
		|| typeof host.node_id !== "string" || !host.node_id || !Array.isArray(observation.jobs)) return;
	const matches = observation.jobs.filter(job => job?.request_id === response.responseId);
	const job = matches[0];
	const served = job?.served_identity;
	if (matches.length !== 1 || job.id !== response.responseId || job.model !== response.responseModel
		|| job.state !== "completed" || job.generation_complete !== true || job.delivery_state !== "delivered"
		|| !Number.isSafeInteger(job.accepted_at_unix_ms) || job.accepted_at_unix_ms < started || job.accepted_at_unix_ms > Date.now()
		|| served?.node_id !== host.node_id || served.host_generation !== host.host_generation
		|| served.mode !== host.mode || served.instance !== config.instance
		|| served.logical_model !== job.model || served.serving_variant_id !== job.model) return;
	const name = await registeredName(config, served.node_id, signal);
	if (name && (response.model === "auto@auto" || response.model === "auto@" + name
		|| response.model === job.model)) return name;
}

async function annotate(config, options, chunk, started) {
	const replay = chunk.replayState;
	if (replay?.response === null || typeof replay?.response !== "object") return chunk;
	const { kinfNode: untrusted, ...response } = replay.response;
	if (chunk.reason?.kind === "stop" && response.stopReason === "stop"
		&& (auto.test(options.model) || (response.model === response.responseModel && response.kinfTimings))
		&& response.kind === "pi-ai" && response.version === 2 && response.api === "openai-completions"
		&& response.provider === options.provider && response.model === options.model
		&& typeof response.responseId === "string" && /^kinf-[0-9]{1,20}-[0-9]{1,20}$/.test(response.responseId)
		&& typeof response.responseModel === "string" && /^chat-[A-Za-z0-9][A-Za-z0-9_-]{0,94}$/.test(response.responseModel)
		&& !options.signal?.aborted) {
		const deadline = AbortSignal.timeout(1000);
		const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
		try {
			const name = await observedNode(config, response, started, signal);
			if (name && !signal.aborted) response.kinfNode = name;
		} catch {
			// Observation is optional. Never retry or discard the delivered model output.
		}
	}
	return { ...chunk, replayState: { ...replay, response } };
}

export function nodeReadout(config) {
	if (!Number.isInteger(config?.port) || config.port < 1 || config.port > 65535
		|| typeof config.instance !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(config.instance)
		|| typeof config.registry !== "string" || !isAbsolute(config.registry) || /^[\\/]{2}/.test(config.registry)
		|| typeof config.registrySha256 !== "string" || !/^[a-f0-9]{64}$/.test(config.registrySha256)) {
		throw new Error("dsh-response-meta: invalid kinfObservation configuration");
	}
	return async function* (options, next) {
		if (options.provider !== "kinf-litellm" ||
			(!auto.test(options.model) && !/^chat-[A-Za-z0-9][A-Za-z0-9_-]{0,94}$/.test(options.model))) {
			yield* next();
			return;
		}
		const started = Date.now();
		for await (const chunk of next()) {
			yield chunk.type === "finish" ? await annotate(config, options, chunk, started) : chunk;
		}
	};
}
