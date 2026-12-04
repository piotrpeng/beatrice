// 平台安装包：每个平台一行，上传 ZIP、进度、取消、错误。
import { ChangeEvent, useCallback, useEffect, useRef, useState } from "react";
import { IconStop, IconUpload } from "../../icons";
import { Copyable } from "../../components/ui";
import { MAX_ASSET_BYTES, PLATFORMS, formatBytes, type Asset, type Assets, type Platform } from "./model";

type UploadState = { progress: number; error?: string };

export default function AssetsEditor({
  token,
  version,
  assets,
  onAssets,
  onBusy,
  readOnly = false,
}: {
  token: string;
  version: string;
  assets: Assets;
  onAssets: (updater: (cur: Assets) => Assets) => void;
  onBusy: (busy: boolean) => void;
  readOnly?: boolean;
}) {
  const [uploads, setUploads] = useState<Partial<Record<Platform, UploadState>>>({});
  const requests = useRef<Partial<Record<Platform, XMLHttpRequest>>>({});

  const sync = () => onBusy(Object.values(requests.current).some(Boolean));
  const setState = (platform: Platform, state: UploadState) => setUploads((cur) => ({ ...cur, [platform]: state }));

  const abortAll = useCallback(() => {
    Object.values(requests.current).forEach((r) => r?.abort());
    requests.current = {};
  }, []);
  useEffect(() => abortAll, [abortAll]);
  // 切换版本时父级会换 key 重建本组件，卸载即中止上传。

  const upload = (platform: Platform, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !token || !version.trim()) return;
    if (!file.name.toLowerCase().endsWith(".zip")) return setState(platform, { progress: 0, error: "仅支持 ZIP 文件" });
    if (file.size > MAX_ASSET_BYTES)
      return setState(platform, { progress: 0, error: `文件超过 ${formatBytes(MAX_ASSET_BYTES)} 上限` });

    requests.current[platform]?.abort();
    const request = new XMLHttpRequest();
    const params = new URLSearchParams({ version: version.trim(), platform });
    requests.current[platform] = request;
    setState(platform, { progress: 0 });
    sync();

    const finish = (state: UploadState) => {
      delete requests.current[platform];
      setState(platform, state);
      sync();
    };
    request.open("POST", `/admin/client-releases/assets?${params.toString()}`);
    request.setRequestHeader("Authorization", `Bearer ${token}`);
    // 元数据走 query/header，body 是原始 ZIP 字节：服务端先认管理员、再按块读，
    // 未认证请求不会在解析 multipart 时被落到 CP 的 /tmp。
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader("X-Filename", encodeURIComponent(file.name));
    request.upload.onprogress = (p) => {
      if (p.lengthComputable) setState(platform, { progress: Math.round((p.loaded / p.total) * 100) });
    };
    request.onload = () => {
      let body: any = {};
      try {
        body = JSON.parse(request.responseText || "{}");
      } catch {
        body = {};
      }
      if (request.status < 200 || request.status >= 300) {
        const message = body?.detail?.error || body?.detail || body?.error || request.statusText || "上传失败";
        return finish({ progress: 0, error: String(message) });
      }
      const asset = (body?.result?.asset ?? body?.asset ?? body?.result ?? body) as Asset;
      onAssets((cur) => ({ ...cur, [platform]: { ...asset, platform } }));
      finish({ progress: 100 });
    };
    request.onerror = () => finish({ progress: 0, error: "网络错误，上传失败" });
    request.onabort = () => finish({ progress: 0, error: "已取消上传" });
    request.send(file);
  };

  return (
    <div className="rel-assets">
      {PLATFORMS.map((platform) => {
        const asset = assets[platform];
        const state = uploads[platform];
        const request = requests.current[platform];
        return (
          <div className="rel-asset" key={platform}>
            <div className="rel-asset-name">
              <strong>{platform}</strong>
              <span className={asset ? "ok-text" : "faint"}>{asset ? "已上传" : "未上传"}</span>
            </div>
            <div className="rel-asset-info">
              {asset ? (
                <>
                  <span title={String(asset.filename || asset.file || asset.name || "ZIP")}>
                    {String(asset.filename || asset.file || asset.name || "ZIP")} · {formatBytes(asset.size)}
                  </span>
                  {asset.sha256 && (
                    <Copyable text={asset.sha256}>
                      <span className="rel-sha" title={asset.sha256}>
                        sha256 {asset.sha256.slice(0, 12)}…
                      </span>
                    </Copyable>
                  )}
                </>
              ) : (
                <span className="faint">该平台的客户端不会收到本次更新</span>
              )}
              {request && <progress value={state?.progress ?? 0} max={100} />}
              {state?.error && <span className="err release-upload-error">{state.error}</span>}
            </div>
            <div className="rel-asset-act">
              {request ? (
                <button type="button" className="secondary sm" onClick={() => request.abort()}>
                  <IconStop />
                  取消 {state?.progress ?? 0}%
                </button>
              ) : (
                !readOnly && (
                  <label className={`btn secondary sm file-button ${!version.trim() ? "disabled" : ""}`} title={!version.trim() ? "先填写版本号" : undefined}>
                    <IconUpload />
                    {asset ? "重新上传" : "上传 ZIP"}
                    <input type="file" accept=".zip,application/zip" disabled={!version.trim()} onChange={(e) => upload(platform, e)} />
                  </label>
                )
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
