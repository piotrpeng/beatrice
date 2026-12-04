package com.weaver.seconddev.kworkbridge;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONArray;
import com.alibaba.fastjson.JSONObject;
import com.weaver.common.threadPool.ThreadPoolUtil;
import com.weaver.em.msg.api.entity.Request;
import com.weaver.em.msg.api.entity.Response;
import com.weaver.em.msg.api.rest.OaRest;
import com.weaver.eteams.file.client.file.FileData;
import com.weaver.eteams.file.client.file.FileObj;
import com.weaver.eteams.file.client.param.RemoteUploadParam;
import com.weaver.eteams.file.client.remote.FileDownloadClient;
import com.weaver.eteams.file.client.remote.UploadClientService;
import com.weaver.framework.rpc.annotation.RpcReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import javax.annotation.PreDestroy;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;

/**
 * Kwork 和 E10 工作消息之间的桥（ADR-0043，移植自 multica fork 的 MulticaBridge）。
 * Kwork 控制面够不到 E10，所以这个 bean 长轮询控制面取指令，在 E10 内部调 IM / 文件服务，再把结果 POST 回去。
 * 协议见控制面 awb_cp/team/channel_weaver.py。
 *
 * 配置（weaver-secondev-service.properties，单机部署也可以用 JVM -D 参数）：
 * kwork.bridge.url（控制面对外访问地址）、kwork.bridge.token（管理端「聊天工具渠道 → 泛微桥接令牌」），
 * kwork.bridge.employee-id、kwork.bridge.tenant-key。
 */
@Component
public class KworkBridge {

    private static final Logger log = LoggerFactory.getLogger(KworkBridge.class);

    // Read timeout above Kwork's 25s poll window.
    private static final int POLL_READ_TIMEOUT_MS = 40000;
    private static final int RESULT_TIMEOUT_MS = 60000;
    private static final long RETRY_DELAY_MS = 5000;
    // Commands run side by side so a large file does not hold up text replies.
    private static final int WORKERS = 4;
    private static final int MAX_ERROR_CHARS = 500;

    // IM paths Kwork may ask for; anything else is refused.
    private static final String[] IM_PATHS = {
        "/send/sendSingleMsg", "/send/sendGroupMsg", "/msg/batchQueryMsgDetail",
        "/ai/getGroupMsgSummary", "/group/syncGroupInfo"
    };

    @RpcReference
    private OaRest oaRest;

    @RpcReference
    private FileDownloadClient fileDownloadClient;

    @RpcReference
    private UploadClientService uploadClientService;

    @Value("${kwork.bridge.url:}")
    private String baseUrl;

    @Value("${kwork.bridge.token:}")
    private String token;

    // Uploads are attributed to this E10 user; without one, to the person
    // the reply answers (Kwork sends their uid with the upload).
    @Value("${kwork.bridge.employee-id:0}")
    private Long employeeId;

    @Value("${kwork.bridge.tenant-key:}")
    private String tenantKey;

    private volatile boolean stopped;

    private ExecutorService pool;

    private ExecutorService workers;

    // Started once the application is ready: commands run any earlier hit IM
    // RPC clients that were not usable yet (NullPointerException). The loop
    // carries no request user context; E10 IM calls work without one.
    @EventListener(ApplicationReadyEvent.class)
    public void start() {
        if (baseUrl.isEmpty() || token.isEmpty()) {
            log.error("kwork bridge disabled: kwork.bridge.url / kwork.bridge.token not configured");
            return;
        }
        baseUrl = baseUrl.replaceAll("/+$", "");
        // Read the -D parameters directly too, in case the platform's property
        // resolution does not surface them through @Value.
        if (employeeId == null || employeeId == 0L) {
            employeeId = Long.valueOf(System.getProperty("kwork.bridge.employee-id", "0"));
        }
        if (tenantKey.isEmpty()) {
            tenantKey = System.getProperty("kwork.bridge.tenant-key", "");
        }
        log.info("kwork bridge starting: url=" + baseUrl + " employee-id=" + employeeId + " tenant-key=" + tenantKey);
        pool = ThreadPoolUtil.getPool("kwork-bridge", 1, 1);
        workers = ThreadPoolUtil.getPool("kwork-bridge-exec", WORKERS, WORKERS);
        pool.submit(new Runnable() {
            public void run() {
                loop();
            }
        });
    }

    @PreDestroy
    public void stop() {
        stopped = true;
    }

    private void loop() {
        while (!stopped) {
            try {
                String body = http("GET", baseUrl + "/team/hooks/weaver/bridge/poll", null, POLL_READ_TIMEOUT_MS);
                JSONArray commands = JSON.parseObject(body).getJSONArray("commands");
                if (commands == null) {
                    continue;
                }
                for (int i = 0; i < commands.size(); i++) {
                    final JSONObject cmd = commands.getJSONObject(i);
                    Runnable task = new Runnable() {
                        public void run() {
                            runAndReport(cmd);
                        }
                    };
                    try {
                        workers.submit(task);
                    } catch (RejectedExecutionException e) {
                        task.run();
                    }
                }
            } catch (Exception e) {
                log.error("kwork bridge poll failed, retrying", e);
                sleep(RETRY_DELAY_MS);
            }
        }
    }

    private void runAndReport(JSONObject cmd) {
        JSONObject result = execute(cmd);
        try {
            http("POST", baseUrl + "/team/hooks/weaver/bridge/results", result.toJSONString(), RESULT_TIMEOUT_MS);
        } catch (Exception e) {
            log.error("kwork bridge result post failed for " + cmd.getString("op"), e);
        }
    }

    private JSONObject execute(JSONObject cmd) {
        JSONObject result = new JSONObject();
        result.put("id", cmd.getString("id"));
        String op = cmd.getString("op");
        try {
            if ("im".equals(op)) {
                im(cmd, result);
            } else if ("download".equals(op)) {
                download(cmd, result);
            } else if ("upload".equals(op)) {
                upload(cmd, result);
            } else {
                fail(result, "unknown op " + op);
            }
        } catch (Exception e) {
            log.error("kwork bridge command " + op + " failed", e);
            String error = e.toString();
            fail(result, error.length() > MAX_ERROR_CHARS ? error.substring(0, MAX_ERROR_CHARS) : error);
            // Right after a restart, and while the IM service restarts, its
            // instance is not discoverable yet: the call never reached it, so
            // Kwork waits and sends again.
            if (error.contains("instance does not exist")) {
                result.put("unavailable", true);
            }
        }
        return result;
    }

    private void im(JSONObject cmd, JSONObject result) {
        String path = cmd.getString("url");
        boolean allowed = false;
        for (String p : IM_PATHS) {
            allowed |= p.equals(path);
        }
        if (!allowed) {
            fail(result, "im path not allowed: " + path);
            return;
        }
        Request request = new Request();
        request.setUrl(path);
        request.setParam(cmd.getString("param"));
        request.setAsync(false);
        Response response = oaRest.executeIm(request, null);
        if (response == null) {
            fail(result, "empty IM response");
            return;
        }
        result.put("ok", response.isSuccess());
        result.put("data", response.getData());
        if (!response.isSuccess()) {
            result.put("error", JSON.toJSONString(response.getActionMsg()));
        }
    }

    private void download(JSONObject cmd, JSONObject result) {
        FileData file = fileDownloadClient.getFileByte(Long.valueOf(cmd.getString("file_id")));
        if (file == null || file.getData() == null) {
            fail(result, file == null ? "file not found" : "no content: " + file.getMsg());
            return;
        }
        result.put("ok", true);
        result.put("data", Base64.getEncoder().encodeToString(file.getData()));
        FileObj obj = file.getFileObj();
        if (obj != null) {
            result.put("name", obj.getName());
            result.put("mime", obj.getType());
        }
    }

    private void upload(JSONObject cmd, JSONObject result) {
        byte[] bytes = Base64.getDecoder().decode(cmd.getString("data"));
        RemoteUploadParam param = new RemoteUploadParam(cmd.getString("name"), String.valueOf(System.currentTimeMillis()), "im");
        param.setSize((long) bytes.length);
        param.setTenantKey(tenantKey);
        Long uploader = employeeId;
        String asker = cmd.getString("employee_id");
        if ((uploader == null || uploader == 0L) && asker != null && !asker.isEmpty()) {
            uploader = Long.valueOf(asker);
        }
        FileObj obj = uploadClientService.remoteUpload(bytes, uploader, tenantKey, param);
        if (obj == null || obj.getId() == null) {
            fail(result, "upload returned no file");
            return;
        }
        result.put("ok", true);
        result.put("file_id", String.valueOf(obj.getId()));
    }

    private static void fail(JSONObject result, String error) {
        result.put("ok", false);
        result.put("error", error);
    }

    private String http(String method, String url, String body, int readTimeoutMs) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(readTimeoutMs);
        conn.setRequestProperty("Authorization", "Bearer " + token);
        if (body != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            OutputStream out = conn.getOutputStream();
            try {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            } finally {
                out.close();
            }
        }
        int code = conn.getResponseCode();
        InputStream in = code < 400 ? conn.getInputStream() : conn.getErrorStream();
        String text = in == null ? "" : read(in);
        if (code >= 400) {
            throw new IllegalStateException(method + " " + url + " -> " + code + " " + text);
        }
        return text;
    }

    private static String read(InputStream in) throws Exception {
        try {
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            int n;
            while ((n = in.read(chunk)) > 0) {
                buf.write(chunk, 0, n);
            }
            return new String(buf.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            in.close();
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
