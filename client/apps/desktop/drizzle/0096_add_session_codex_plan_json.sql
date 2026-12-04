-- Codex 计划模式跨重启持久化：把最近一次 native update_plan 的快照落到会话行上。
--
-- 快照形状 {turnId, plan[], state}，state ∈ active | interrupted | sealed。
-- 只在 agent_kind='codex' 的行上有值；NULL = 这个会话当前没有计划。
ALTER TABLE `sessions` ADD `codex_plan_json` text;
