/**
 * pi-auto-unattended 的等待件心跳（hub lease）extension 入口。
 *
 * 实现在 pi-auto-lease/extension（唯一实现，不在本包复制）；用户只配置本包即可，
 * pi list 不再出现内部实现包 pi-auto-lease。
 */
export { default } from "pi-auto-lease/extension";
