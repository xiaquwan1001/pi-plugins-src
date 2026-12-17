import test from "node:test";
import assert from "node:assert/strict";

import { cli, cliAsync, tempBoard } from "./helpers.mjs";

test("concurrent CLI claims: exactly one winner for one task", async (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	const created = cli(g.env, ["create", "race", "--cwd", g.cwd, "--json"]);
	assert.equal(created.code, 0);
	const results = await Promise.all(Array.from({ length: 12 }, () => cliAsync(g.env, ["claim", "--cwd", g.cwd, "--json"])));
	const winners = results.filter((r) => r.code === 0);
	const losers = results.filter((r) => r.code === 3);
	assert.equal(winners.length, 1);
	assert.equal(losers.length, 11);
	assert.equal(new Set(winners.map((w) => w.json.token)).size, 1);
});

test("concurrent CLI claims with conflicting locks: one wins and no lock leaks", async (t) => {
	const g = tempBoard();
	t.after(() => g.cleanup());
	for (const title of ["a", "b", "c"]) {
		assert.equal(cli(g.env, ["create", title, "--cwd", g.cwd, "--lock", "repo:shared", "--json"]).code, 0);
	}
	const results = await Promise.all(Array.from({ length: 9 }, () => cliAsync(g.env, ["claim", "--cwd", g.cwd, "--json"])));
	assert.equal(results.filter((r) => r.code === 0).length, 1);
	assert.equal(results.filter((r) => r.code === 3).length, 8);
	const res = cli(g.env, ["resource", "list", "--json"]);
	assert.equal(res.code, 0);
	const holders = res.json.resources.find((r) => r.resource === "repo:shared").holders;
	assert.equal(holders.length, 1);
});
