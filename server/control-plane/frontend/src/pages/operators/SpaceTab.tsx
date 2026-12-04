// 空间页签：这个人的磁盘占用，和他个人目录的文件树（勾选直接删除）；代建工作区也在这里。
import { Link } from "react-router-dom";
import { isAiAccount } from "../../components/AccountLabel";
import { EmptyState } from "../../components/ui";
import SpaceBrowser from "../space/SpaceBrowser";
import { bytes, quotaInfo } from "./data";
import type { DetailCtx } from "./types";

export default function SpaceTab({ ctx }: { ctx: DetailCtx }) {
  if (!ctx.operator.home_node_id) return <div className="acc-pane"><EmptyState>没有归属节点，没有可浏览的目录。</EmptyState></div>;
  const q = quotaInfo(ctx.detail);
  return (
    <div className="acc-pane">
      <div className="space-head">
        <span>
          磁盘占用 <b className="num">{ctx.nodeError ? "—" : bytes(q.wsUsed)}</b>
          {!ctx.nodeError && <span className="muted">{q.wsPct === null ? " / 不限" : ` / ${bytes(q.wsLimit)}（${q.wsPct}%）`}，home、工作区和会话数据合计</span>}
        </span>
        <span className="muted">
          <Link className="link" to={`/space?users=${encodeURIComponent(ctx.operator.id)}`}>按项目批量清理 →</Link>
        </span>
        {!isAiAccount(ctx.operator) && (
          <button type="button" className="secondary sm" disabled={!!ctx.nodeError} onClick={ctx.newWorkspace}>代建工作区</button>
        )}
      </div>
      <SpaceBrowser token={ctx.token} target={{ userId: ctx.operator.id }} rev={ctx.rev} onCleaned={() => void ctx.reloadAll()} />
    </div>
  );
}
