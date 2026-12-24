/**
 * pi-auto-unattended 的 boot-brief extension 入口。
 *
 * 实现在 pi-auto-boot/extension（唯一实现，不在本包复制）；用户只配置本包即可同时获得
 * auto_switch / 开机简报 / hub lease 心跳，pi list 不再出现内部实现包 pi-auto-boot。
 */
export { default } from "pi-auto-boot/extension";
