import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { finalError, RequestEvidence, SESSION_STOP } from "../src/policy/pool-error.ts";

const review = "Request blocked before forwarding. Check the conversation and tool output for the following possible issues: database connection string with a password.";
const stopped = "This session was stopped due to a possible key, token or sign-in credential.";
const failure = message => ({ role: "assistant", stopReason: "error", errorMessage: "400: " + JSON.stringify({ code: "invalid_request_error", message }) });

test("only an explicit session stop survives as session-scoped evidence", () => {
  const marker = crypto.randomUUID();
  for (const [reason, scoped] of [[review, true], [stopped, false], [SESSION_STOP, false]]) {
    const message = reason === SESSION_STOP ? reason : reason + " " + marker;
    const error = { code: "credential_risk", message };
    for (const end of [failure(message), { ...failure(""), errorMessage: message },
      { ...failure(""), errorMessage: "HTTP 400: " + JSON.stringify({ error }) }]) {
      assert.equal(finalError(end), "credential_risk");
      const request = new RequestEvidence();
      request.response(400, { "x-pool-error": "credential_risk" });
      const v = request.finish(end);
      assert.equal(v.request_scoped, scoped);
      assert.equal(v.retryable, false);
      assert.ok(!JSON.stringify(v).includes(marker));
    }
    const stream = new RequestEvidence();
    stream.stream({ type: "response.failed", response: { error } });
    assert.equal(stream.finish(failure("unknown")).request_scoped, scoped);
    stream.response(200, {});
    assert.equal(stream.finish({ role: "assistant", stopReason: "stop" }), undefined);
  }
  for (const reason of ["quoted " + review, "quoted " + stopped, review.split(":")[0], "database password", "invalid_request_error"]) {
    assert.equal(finalError(failure(reason)), undefined);
  }
  assert.equal(finalError({ ...failure(stopped), stopReason: "stop" }), undefined);
  assert.equal(finalError({ ...failure(stopped), role: "toolResult" }), undefined);
});

test("skill: two cuts inside the same batch, bounded tail, no message, argument, unknown ID or parser error output", t => {
  const script = fileURLToPath(new URL("../skills/astra-quality/scripts/risk-branches.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "risk-tail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = crypto.randomUUID();
  const path = join(dir, marker + ".jsonl");
  const row = (id, parentId, message) => JSON.stringify({ type: "message", id, parentId, message });
  const call = id => ({ type: "toolCall", id, arguments: { marker } });
  const result = toolCallId => ({ role: "toolResult", toolCallId, details: { marker } });
  const user = { role: "user", content: marker };
  const rows = [row("00000000", null, { ...user, content: marker.repeat(9000) }),
    row("00000001", "00000000", { role: "assistant", content: [call("a"), call("b")] }),
    row("00000002", "00000001", result("a")), row("00000003", "00000002", result("b")),
    row("00000004", "00000003", failure(review)), row("00000005", "00000002", user),
    row("00000006", "00000005", failure(review)), row("00000007", "00000001", user),
    row("00000008", "00000007", failure(stopped + " " + marker)), row(marker, "00000008", user), "{" + marker];
  writeFileSync(path, rows.join("\n"));
  const run = () => spawnSync(process.execPath, [script, path], { encoding: "utf8" });
  const got = run();
  assert.equal(got.status, 0);
  assert.ok(!got.stderr && !got.stdout.includes(marker));
  assert.deepEqual(JSON.parse(got.stdout), { partial: true, invalid: 2, events: [
    { failed: "00000004", parent: "00000003", signal: "credential_risk" },
    { fork: "00000005", parent: "00000002", missingResults: 1 },
    { failed: "00000006", parent: "00000005", signal: "credential_risk" },
    { fork: "00000007", parent: "00000001", missingResults: 2 },
    { failed: "00000008", parent: "00000007", signal: SESSION_STOP },
  ] });
  rmSync(path);
  const missing = run();
  assert.equal(missing.status, 1);
  assert.ok(!missing.stdout && !missing.stderr.includes(marker));
});
