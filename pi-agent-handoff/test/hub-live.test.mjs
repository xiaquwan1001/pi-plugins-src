// 对**真实 hub** 的联调用例：只在 `PI_HUB_LIVE=1` 且本机 hub 可连时跑，否则诚实 SKIP。
//
// 为什么要有它（2026-12-10）：`hub-provider.test.mjs` 用假服务器，夹具错误体写成扁平 `{code,message}`，
// 而真 hub 回的是嵌套信封 `{error:{message,code}}` —— 客户端只读扁平 ⇒ 403/404/409 的词表映射在真机上
// 永远不生效，全套假服务器用例仍绿。当前 hub（0.87.0+）主传输是通用会话面，这条用例拿真端点钉三件事：
//   1. `GET /v1/sessions?limit=1` 真的存在且可用（能力探活走当前 hub 通用面，不依赖已删除的 `/v1/handoff`）；
//   2. 窄令牌 `PI_HUB_TOKEN` 足够调通用会话面（hub spawn 时会注入，这里用 `PI_HUB_LIVE_TOKEN` 传入）；
//   3. **负向路径真的映射**：`cwd_missing` 的嵌套 `{error:{code}}` 必须映射到 `cwd-missing`
//      （不做成功交接：POST 成功会 spawn 新会话并 abort 旧会话，不是测试该干的事）。
//
// 跑法：`PI_HUB_LIVE=1 PI_HUB_LIVE_TOKEN=$(<~/.config/pi-hub/token) npm test -- --test-name-pattern=live`
import assert from "node:assert/strict";
import test from "node:test";

import { hubCapability, hubSubmit, resolveHubEndpoint } from "../src/providers/hub.ts";

const LIVE = process.env.PI_HUB_LIVE === "1";
const endpoint = LIVE ? resolveHubEndpoint({ ...process.env, PI_HUB_TOKEN: process.env.PI_HUB_LIVE_TOKEN }) : undefined;
const skip = !LIVE ? "PI_HUB_LIVE=1 才跑（默认不碰真 hub）" : undefined;

test("live：真 hub 的通用会话面能力（窄令牌）+ 负向错误词表映射", { skip }, async () => {
	const cap = await hubCapability(endpoint);
	assert.ok(
		cap?.available,
		`真 hub 应报 available（端点=${endpoint?.url} tokenSource=${endpoint?.tokenSource}）；无通用会话面/鉴权失败会 undefined`,
	);

	const tempCwd = `/tmp/pi-agent-handoff-live-missing-${process.pid}-${Date.now()}`;
	const missingCwd = await hubSubmit(endpoint, {
		from: "pi-agent-handoff-live-probe",
		cwd: tempCwd,
		brief: "x".repeat(80),
	});
	assert.equal(missingCwd.ok, false);
	assert.equal(missingCwd.reason, "cwd-missing", "真 hub 的嵌套信封 `{error:{code}}` 必须映射到词表且不建会话");
});
