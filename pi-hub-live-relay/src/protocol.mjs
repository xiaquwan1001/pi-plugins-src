/**
 * attach live relay wire protocol (HUB-CONTRACT.md §1.2–§1.3): frozen constants, frame builders,
 * JSONL encode/parse and pure schema validation.
 *
 * This file is the local protocol face for pi-hub-live-relay. It does NOT read pi-hub-protocol
 * fixtures: contract-check compares against `pi-hub-protocol/fixtures/attach-relay/` once the hub
 * side ships it.
 */

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_VERSION = 1;
/** Hard line cap for one JSONL frame (UTF-8 bytes, excluding the trailing newline). */
export const MAX_FRAME_BYTES = 65536;
/** Relay never replays history; disconnects are filled by the authoritative JSONL tail. */
export const REPLAY_WINDOW = 0;

export const ERROR_CODES = Object.freeze([
	"bad_version",
	"bad_token",
	"unknown_session",
	"relay_busy",
	"frame_too_large",
]);

export const FRAME_TYPES = Object.freeze(["hello", "ready", "event", "ping", "ack", "error"]);

/** The frozen attach-relay event subset (assistant_message / user_message / history are NOT sent). */
export const RELAY_EVENT_TYPES = Object.freeze([
	"assistant_start",
	"thinking_delta",
	"text_delta",
	"thinking_end",
	"text_end",
	"tool_start",
	"tool_end",
	"turn_end",
]);

/** Frame sort order used by serialization round-trip tests. */
export function buildHello({ token, sessionId, pid = process.pid, cwd = "", relayVersion = RELAY_VERSION } = {}) {
	return { v: RELAY_PROTOCOL_VERSION, type: "hello", token, sessionId, pid, cwd, relayVersion };
}

export function buildEventFrame({ sessionId, relaySeq, ts, event } = {}) {
	return { v: RELAY_PROTOCOL_VERSION, type: "event", sessionId, relaySeq, ts, event };
}

export function buildPingFrame() {
	return { v: RELAY_PROTOCOL_VERSION, type: "ping" };
}

export function buildAckFrame(relaySeq = 0) {
	return { v: RELAY_PROTOCOL_VERSION, type: "ack", relaySeq };
}

export function buildErrorFrame(code, message = "") {
	return { v: RELAY_PROTOCOL_VERSION, type: "error", code, message };
}

/** One JSON object per line, UTF-8, terminated by `\n`. */
export function encodeFrame(frame) {
	return `${JSON.stringify(frame)}\n`;
}

/** UTF-8 byte length of a serialized frame without the trailing newline. */
export function frameByteLength(frame) {
	return Buffer.byteLength(JSON.stringify(frame), "utf8");
}

/**
 * Parse one JSONL line. Only structural checks here (JSON object + v/type string); per-type
 * schema checks live in validateRelayFrame so unknown future frame types can be ignored by callers.
 * @returns {{ok: true, frame: any} | {ok: false, error: string}}
 */
export function parseFrame(line) {
	const text = String(line ?? "").replace(/\r$/, "");
	if (!text.trim()) return { ok: false, error: "empty_frame" };
	let value;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return { ok: false, error: `invalid_json: ${error?.message ?? error}` };
	}
	if (!isPlainObject(value)) return { ok: false, error: "frame_not_object" };
	if (value.v !== RELAY_PROTOCOL_VERSION) return { ok: false, error: `bad_version: ${JSON.stringify(value.v)}` };
	if (typeof value.type !== "string" || !value.type) return { ok: false, error: "missing_type" };
	return { ok: true, frame: value };
}

function isPlainObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isNonNegInt(value) {
	return Number.isInteger(value) && value >= 0;
}
function isPosInt(value) {
	return Number.isInteger(value) && value > 0;
}
function isOptionalNonNegNumber(value) {
	return value === undefined || value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

const HEX_HINT = "must be a string";

/** Validate one relay event payload against the frozen subset. Returns a list of problems. */
export function validateRelayEvent(event) {
	const problems = [];
	if (!isPlainObject(event)) return ["event must be an object"];
	const type = event.type;
	if (typeof type !== "string" || !RELAY_EVENT_TYPES.includes(type)) {
		return [`event.type not in relay subset: ${JSON.stringify(type)}`];
	}
	const where = (field) => `${type}.${field}`;
	const checkIndices = ({ requireBlock = false } = {}) => {
		if (!isNonNegInt(event.turnIndex)) problems.push(`${where("turnIndex")} must be a non-negative integer`);
		if (!isNonNegInt(event.messageIndex)) problems.push(`${where("messageIndex")} must be a non-negative integer`);
		if (event.blockIndex === undefined || event.blockIndex === null) {
			if (requireBlock) problems.push(`${where("blockIndex")} must be a non-negative integer`);
		} else if (!isNonNegInt(event.blockIndex)) {
			problems.push(`${where("blockIndex")} must be a non-negative integer or null`);
		}
	};
	switch (type) {
		case "assistant_start":
			if (!isNonNegInt(event.turnIndex)) problems.push(`${where("turnIndex")} must be a non-negative integer`);
			if (!isPosInt(event.messageIndex)) problems.push(`${where("messageIndex")} must be a positive integer`);
			if (event.blockIndex !== null) problems.push(`${where("blockIndex")} must be null on assistant_start`);
			if ("index" in event) problems.push(`${where("index")} must not be present on assistant_start`);
			break;
		case "thinking_delta":
		case "text_delta":
			checkIndices();
			if (typeof event.delta !== "string") problems.push(`${where("delta")} ${HEX_HINT}`);
			if (!("index" in event) || event.index !== event.blockIndex) {
				problems.push(`${where("index")} must equal blockIndex`);
			}
			if (!isNonNegInt(event.index) && event.index !== null) problems.push(`${where("index")} must be a non-negative integer or null`);
			break;
		case "thinking_end":
		case "text_end":
			checkIndices();
			if (typeof event.text !== "string") problems.push(`${where("text")} ${HEX_HINT}`);
			if (!("index" in event) || event.index !== event.blockIndex) {
				problems.push(`${where("index")} must equal blockIndex`);
			}
			if (!isNonNegInt(event.index) && event.index !== null) problems.push(`${where("index")} must be a non-negative integer or null`);
			break;
		case "tool_start":
			checkIndices();
			if (typeof event.id !== "string" || !event.id) problems.push(`${where("id")} must be a non-empty string`);
			if (typeof event.name !== "string" || !event.name) problems.push(`${where("name")} must be a non-empty string`);
			if (!("args" in event)) problems.push(`${where("args")} is required`);
			break;
		case "tool_end":
			checkIndices();
			if (typeof event.id !== "string" || !event.id) problems.push(`${where("id")} must be a non-empty string`);
			if (typeof event.name !== "string" || !event.name) problems.push(`${where("name")} must be a non-empty string`);
			if ("isError" in event && typeof event.isError !== "boolean") problems.push(`${where("isError")} must be boolean`);
			if (!isOptionalNonNegNumber(event.durationMs)) problems.push(`${where("durationMs")} must be a non-negative number or null`);
			if ("preview" in event && typeof event.preview !== "string") problems.push(`${where("preview")} must be a string`);
			break;
		case "turn_end":
			for (const forbidden of ["turnIndex", "messageIndex", "blockIndex", "index"]) {
				if (forbidden in event) problems.push(`${where(forbidden)} must not be present on turn_end`);
			}
			if ("usage" in event && event.usage !== null && !isPlainObject(event.usage)) problems.push(`${where("usage")} must be an object or null`);
			if (!isOptionalNonNegNumber(event.durationMs)) problems.push(`${where("durationMs")} must be a non-negative number or null`);
			break;
		default:
			break;
	}
	return problems;
}

/** Validate one full relay frame (hello/ready/event/ping/ack/error). Returns a list of problems. */
export function validateRelayFrame(frame) {
	const problems = [];
	if (!isPlainObject(frame)) return ["frame must be an object"];
	if (frame.v !== RELAY_PROTOCOL_VERSION) problems.push(`v must be ${RELAY_PROTOCOL_VERSION}`);
	if (typeof frame.type !== "string" || !FRAME_TYPES.includes(frame.type)) {
		problems.push(`type not in wire frame set: ${JSON.stringify(frame.type)}`);
		return problems;
	}
	switch (frame.type) {
		case "hello":
			if (typeof frame.token !== "string" || !frame.token) problems.push("hello.token must be a non-empty string");
			if (typeof frame.sessionId !== "string" || !frame.sessionId) problems.push("hello.sessionId must be a non-empty string");
			if (!isPosInt(frame.pid)) problems.push("hello.pid must be a positive integer");
			if (typeof frame.cwd !== "string") problems.push("hello.cwd must be a string");
			if (frame.relayVersion !== RELAY_VERSION) problems.push(`hello.relayVersion must be ${RELAY_VERSION}`);
			break;
		case "ready":
			if (typeof frame.sessionId !== "string" || !frame.sessionId) problems.push("ready.sessionId must be a non-empty string");
			if (!isPosInt(frame.epoch)) problems.push("ready.epoch must be a positive integer");
			if (frame.maxFrameBytes !== MAX_FRAME_BYTES) problems.push(`ready.maxFrameBytes must be ${MAX_FRAME_BYTES}`);
			if (frame.replayWindow !== REPLAY_WINDOW) problems.push(`ready.replayWindow must be ${REPLAY_WINDOW}`);
			break;
		case "event": {
			if (typeof frame.sessionId !== "string" || !frame.sessionId) problems.push("event.sessionId must be a non-empty string");
			if (!isNonNegInt(frame.relaySeq)) problems.push("event.relaySeq must be a non-negative integer");
			if (typeof frame.ts !== "string" || !Number.isFinite(Date.parse(frame.ts))) problems.push("event.ts must be an ISO timestamp");
			const eventProblems = validateRelayEvent(frame.event);
			for (const p of eventProblems) problems.push(`event.event.${p}`);
			if (frameByteLength(frame) > MAX_FRAME_BYTES) problems.push(`event frame exceeds ${MAX_FRAME_BYTES} bytes`);
			break;
		}
		case "ping":
			break;
		case "ack":
			if (!isNonNegInt(frame.relaySeq)) problems.push("ack.relaySeq must be a non-negative integer");
			break;
		case "error":
			if (typeof frame.code !== "string" || !ERROR_CODES.includes(frame.code)) {
				problems.push(`error.code not in ${ERROR_CODES.join("|")}: ${JSON.stringify(frame.code)}`);
			}
			if (typeof frame.message !== "string") problems.push("error.message must be a string");
			break;
		default:
			break;
	}
	return problems;
}
