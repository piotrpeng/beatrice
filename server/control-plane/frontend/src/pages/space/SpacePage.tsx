// 空间清理：清理（选人 × 选项目 × 预览 × 执行）/ 清理记录 / 规则。
// 地址栏：tab=clean|orders|rules；users=<id,id>（账号列表批量栏带过来）；node=<id>（节点详情带过来）；order=<id>（打开某张清理单）。
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { listNodes, listOperators, spaceApi, type ControlPlaneNode, type ControlPlaneOperator, type SpaceCatalogItem, type SpaceRule } from "../../api";
import { useAuth } from "../../auth";
import { ErrorBar, PageBody, PageHeader } from "../../components/ui";
import CleanTab from "./CleanTab";
import OrdersTab from "./OrdersTab";
import RulesTab from "./RulesTab";
import { errorText } from "./shared";
import "../../styles/space.css";

type Tab = "clean" | "orders" | "rules";
const TABS: Array<[Tab, string]> = [["clean", "清理"], ["orders", "清理记录"], ["rules", "规则"]];

export default function SpacePage() {
  const { token } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = (TABS.some(([id]) => id === params.get("tab")) ? params.get("tab") : "clean") as Tab;
  const [catalog, setCatalog] = useState<SpaceCatalogItem[]>([]);
  const [rules, setRules] = useState<SpaceRule[]>([]);
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [cat, ruleSet, ops, nodeList] = await Promise.all([spaceApi.catalog(token), spaceApi.rules(token), listOperators(token), listNodes(token)]);
      setCatalog(cat.items);
      setRules(ruleSet.rules);
      setOperators(ops);
      setNodes(nodeList);
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  const go = (next: Record<string, string>) => setParams(next, { replace: false });
  const showOrder = (orderId: string) => go(orderId ? { tab: "orders", order: orderId } : { tab: "orders" });

  if (!token) return null;
  return (
    <>
      <PageHeader title="空间清理" />
      <PageBody>
        {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
        <nav className="tabs" role="tablist">
          {TABS.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={`tab${tab === id ? " active" : ""}`} onClick={() => go({ tab: id })}>{label}</button>
          ))}
        </nav>
        {tab === "clean" && catalog.length > 0 && (
          <CleanTab
            token={token}
            catalog={catalog}
            operators={operators}
            nodes={nodes}
            initialUsers={(params.get("users") || "").split(",").filter(Boolean)}
            initialNode={params.get("node") || ""}
            onStarted={showOrder}
          />
        )}
        {tab === "orders" && <OrdersTab token={token} operators={operators} nodes={nodes} rules={rules} focus={params.get("order") || ""} onFocus={showOrder} />}
        {tab === "rules" && (
          <RulesTab token={token} rules={rules} catalog={catalog} operators={operators} nodes={nodes} onSaved={setRules} onRan={showOrder} />
        )}
      </PageBody>
    </>
  );
}
