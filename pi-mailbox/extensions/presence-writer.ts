/**
 * pi-mailbox 的第二 extension 入口：在线名册（presence）writer。
 *
 * 实现在 pi-session-registry/extension（唯一实现，不在本包复制）；由本包作为唯一配置入口加载，
 * 这样用户只需安装/配置 pi-mailbox（跨会话消息），不必在 pi list 里看到内部库 pi-session-registry。
 * 不注册任何 tool / command，也不发送消息；只有有 UI 的会话写名册。
 */
export { default } from "pi-session-registry/extension";
