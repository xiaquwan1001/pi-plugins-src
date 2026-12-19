// Local shim for `openclaw/plugin-sdk/config-mutation`.
// The vendored closure only calls `mutateConfigFile` from accounts.js#triggerWeixinChannelReload
// (bump `channels["openclaw-weixin"].channelConfigUpdatedAt` after QR login so an OpenClaw host
// reloads its config). This standalone gateway has no OpenClaw host config to mutate and must not
// read or write ~/.openclaw, so this is an intentional no-op.
export async function mutateConfigFile() {}
