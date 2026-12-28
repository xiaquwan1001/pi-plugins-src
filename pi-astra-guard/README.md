# pi-astra-guard（兼容入口）

自 0.5.0 起，守卫已移入 **`pi-auto-unattended` 8.1.0**。新配置只加载 Auto，保留 `/astra-guard`、`astra-quality` 和既有 `PI_ASTRA_GUARD_*` 变量。见 [Auto 模型策略：配置与恢复](../pi-auto-unified/pi-auto/docs/model-policy.md)。

- 升级时先移除独立守卫 0.4.x 及更早版本的加载声明，避免旧实现与 Auto 重复注册。迁移使用绝对路径的子代理时，改指向 Auto 包内的 `src/units/session/standalone.ts`。
- 仍引用本包 `extensions/pi-astra-guard.ts` 的配置会转发到 `pi-auto-unattended/model-policy`。单独加载兼容入口只启用模型策略，不启动 Auto、boot、lease 或自动加载技能。
- 0.5.0 兼容入口与新版 Auto 在同一 Pi 运行时共用一份策略和结算逻辑。兼容入口不再提供独立实现，也不修改用户配置。
