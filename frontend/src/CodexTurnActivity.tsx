import { GitFork } from "lucide-react";
import ProductIcon, { type ProductIconName } from "./ProductIcon";

export const taskActivities = {
  queued: { label: "等待 Codex 开始", icon: "clock" },
  starting: { label: "正在启动任务", icon: "circle-play" },
  thinking: { label: "正在思考", icon: "brain" },
  waiting_subagents: { label: "正在等待子 Agent", icon: "clock" },
  answering: { label: "正在输出回复", icon: "messages-square" },
  running_command: { label: "正在执行命令", icon: "terminal" },
  reading_web: { label: "正在读取网页", icon: "search" },
  reading_plan: { label: "正在查询待办", icon: "list-checks" },
  updating_plan: { label: "正在更新待办", icon: "list-checks" },
  compacting: { label: "正在压缩上下文", icon: "layers-3" },
  finishing: { label: "正在整理结果", icon: "package-2" },
} as const satisfies Record<string, { label: string; icon: ProductIconName }>;

export type TaskActivity = keyof typeof taskActivities;

export function TaskActivityDot({ running }: { running: boolean }) {
  return <span className="skillgx-task-dot" data-running={running} aria-hidden="true" />;
}

export function TaskActivityIcon({ activity }: { activity: TaskActivity }) {
  if (activity === "waiting_subagents") return <GitFork size={15} aria-hidden="true" />;
  return <ProductIcon name={taskActivities[activity]?.icon ?? "circle-play"} size={15} />;
}
