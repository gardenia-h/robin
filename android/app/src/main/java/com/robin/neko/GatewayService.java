package com.robin.neko;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;
import android.util.Log;
import android.widget.Toast;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.X509Certificate;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.TimeUnit;

import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * Robin 前台保活 Service：拉起并守护内嵌 Go 核心网关进程（librobin.so），
 * 支持自定义端口、局域网共享、崩溃自动重启看门狗、日志环形缓冲与通知栏快捷操作。
 */
public class GatewayService extends Service {
    private static final String TAG = "RobinGatewayService";

    public static final String ACTION_START = "com.robin.neko.ACTION_START";
    public static final String ACTION_STOP = "com.robin.neko.ACTION_STOP";
    public static final String ACTION_RESTART = "com.robin.neko.ACTION_RESTART";
    public static final String ACTION_COPY_V1 = "com.robin.neko.ACTION_COPY_V1";

    public static final int STATE_STOPPED = 0;
    public static final int STATE_STARTING = 1;
    public static final int STATE_RUNNING = 2;
    public static final int STATE_ERROR = 3;

    private static final String CHANNEL_ID = "robin_gateway";
    private static final int NOTIFICATION_ID = 8787;
    private static final int MAX_LOG_LINES = 120;
    private static final int MAX_AUTO_RESTARTS = 3;

    public interface StateListener {
        void onGatewayStateChanged(int state, String message);
    }

    private static final CopyOnWriteArraySet<StateListener> LISTENERS = new CopyOnWriteArraySet<>();
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static final Deque<String> LOG_RING = new ArrayDeque<>(MAX_LOG_LINES);

    private static volatile int currentState = STATE_STOPPED;
    private static volatile String currentMessage = "网关未运行";
    private static volatile long runningSinceMs = 0L;

    private final Object procLock = new Object();
    private Process gatewayProcess;
    private PowerManager.WakeLock wakeLock;
    private volatile boolean stopping = false;
    private int crashCount = 0;

    public static int getState() {
        return currentState;
    }

    public static String getMessage() {
        return currentMessage;
    }

    public static String getRecentLogs() {
        synchronized (LOG_RING) {
            if (LOG_RING.isEmpty()) {
                return "(暂无启动日志)";
            }
            StringBuilder sb = new StringBuilder();
            for (String line : LOG_RING) {
                sb.append(line).append('\n');
            }
            return sb.toString();
        }
    }

    private static void appendLog(String line) {
        if (line == null) return;
        synchronized (LOG_RING) {
            if (LOG_RING.size() >= MAX_LOG_LINES) {
                LOG_RING.removeFirst();
            }
            LOG_RING.addLast(line);
        }
    }

    public static void addListener(StateListener listener) {
        if (listener != null) LISTENERS.add(listener);
    }

    public static void removeListener(StateListener listener) {
        if (listener != null) LISTENERS.remove(listener);
    }

    public static void startGateway(Context context) {
        Intent intent = new Intent(context, GatewayService.class);
        intent.setAction(ACTION_START);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void stopGateway(Context context) {
        Intent intent = new Intent(context, GatewayService.class);
        intent.setAction(ACTION_STOP);
        context.startService(intent);
    }

    public static void restartGateway(Context context) {
        Intent intent = new Intent(context, GatewayService.class);
        intent.setAction(ACTION_RESTART);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        RobinPrefs prefs = new RobinPrefs(this);

        if (ACTION_COPY_V1.equals(action)) {
            String v1 = prefs.getLocalV1Url();
            MAIN_HANDLER.post(() -> {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("Robin", v1));
                    Toast.makeText(getApplicationContext(), "已复制 " + v1, Toast.LENGTH_SHORT).show();
                }
            });
            return START_STICKY;
        }

        if (ACTION_STOP.equals(action)) {
            crashCount = 0;
            stopGatewayInternal();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_RESTART.equals(action)) {
            crashCount = 0;
            stopGatewayInternal();
        }

        stopping = false;
        String displayAddr = prefs.getDisplayAddress();
        promoteToForeground(buildNotification("Robin 启动中...", "正在拉起本地网关 " + displayAddr));
        startGatewayAsync();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        stopGatewayInternal();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startGatewayAsync() {
        synchronized (procLock) {
            if (gatewayProcess != null && gatewayProcess.isAlive()) {
                return;
            }
        }
        publishState(STATE_STARTING, "正在启动 Robin 核心网关...");

        Thread worker = new Thread(() -> {
            RobinPrefs prefs = new RobinPrefs(this);
            String host = prefs.getBindHost();
            int port = prefs.getPort();
            String baseUrl = prefs.getLocalBaseUrl();
            String displayAddr = prefs.getDisplayAddress();

            try {
                File binFile = new File(getApplicationInfo().nativeLibraryDir, "librobin.so");
                if (!binFile.exists()) {
                    String err = "未找到核心二进制: " + binFile.getAbsolutePath();
                    appendLog("[error] " + err);
                    publishState(STATE_ERROR, err);
                    stopForegroundCompat();
                    stopSelf();
                    return;
                }
                if (!binFile.canExecute()) {
                    binFile.setExecutable(true, false);
                }

                File dataDir = new File(getFilesDir(), "data");
                if (!dataDir.exists() && !dataDir.mkdirs()) {
                    Log.w(TAG, "mkdirs failed for " + dataDir.getAbsolutePath());
                }

                List<String> cmd = new ArrayList<>();
                cmd.add(binFile.getAbsolutePath());
                cmd.add("serve");
                cmd.add("--host");
                cmd.add(host);
                cmd.add("--port");
                cmd.add(String.valueOf(port));
                cmd.add("--data-dir");
                cmd.add(dataDir.getAbsolutePath());

                ProcessBuilder pb = new ProcessBuilder(cmd);
                pb.directory(getFilesDir());
                pb.redirectErrorStream(true);

                Map<String, String> env = pb.environment();
                env.put("ROBIN_HOST", host);
                env.put("ROBIN_PORT", String.valueOf(port));
                env.put("ROBIN_DATA_DIR", dataDir.getAbsolutePath());
                env.put("HOME", getFilesDir().getAbsolutePath());
                env.put("TMPDIR", getCacheDir().getAbsolutePath());

                TimeZone tz = TimeZone.getDefault();
                env.put("TZ", tz.getID());
                env.put("ROBIN_TZ_NAME", tz.getID());
                env.put("ROBIN_TZ_OFFSET_SEC", String.valueOf(tz.getOffset(System.currentTimeMillis()) / 1000));

                String dnsServers = resolveActiveDnsServers();
                if (!dnsServers.isEmpty()) {
                    env.put("ROBIN_DNS_SERVERS", dnsServers);
                }

                File caBundle = exportAndroidTrustStorePem();
                if (caBundle != null && caBundle.exists() && caBundle.length() > 0) {
                    env.put("SSL_CERT_FILE", caBundle.getAbsolutePath());
                }
                env.put("SSL_CERT_DIR",
                        "/apex/com.android.conscrypt/cacerts:/system/etc/security/cacerts:/data/misc/keychain/certs-added:/data/misc/user/0/cacerts-added");

                acquireWakeLockIfNeeded(prefs);

                Process proc;
                synchronized (procLock) {
                    if (stopping) return;
                    proc = pb.start();
                    gatewayProcess = proc;
                }

                final String[] lastLine = new String[]{""};
                Thread logDrainer = new Thread(() -> {
                    try (BufferedReader br = new BufferedReader(
                            new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            lastLine[0] = line;
                            appendLog(line);
                            Log.d(TAG, "[go] " + line);
                        }
                    } catch (Exception ignored) {
                    }
                }, "robin-log-drain");
                logDrainer.setDaemon(true);
                logDrainer.start();

                boolean ready = waitUntilHealthy(proc, baseUrl, 50, 150);
                if (stopping) return;

                if (ready) {
                    long startedMs = System.currentTimeMillis();
                    runningSinceMs = startedMs;
                    publishState(STATE_RUNNING, "运行中 · " + displayAddr);
                    updateNotification("Robin 运行中 · " + displayAddr,
                            "点击打开控制台 · " + baseUrl + "/v1");
                    watchProcessExit(proc, lastLine, startedMs, prefs);
                } else {
                    runningSinceMs = 0L;
                    String errDetail = lastLine[0] != null && !lastLine[0].isEmpty()
                            ? lastLine[0]
                            : "核心进程启动超时或端口 " + port + " 被占用";
                    publishState(STATE_ERROR, errDetail);
                    stopGatewayInternal();
                    stopForegroundCompat();
                    stopSelf();
                }
            } catch (Exception e) {
                Log.e(TAG, "failed to start gateway", e);
                appendLog("[exception] " + e.getMessage());
                publishState(STATE_ERROR, "启动失败: " + e.getMessage());
                releaseWakeLock();
                stopForegroundCompat();
                stopSelf();
            }
        }, "robin-launcher");
        worker.setDaemon(true);
        worker.start();
    }

    private void watchProcessExit(Process proc, String[] lastLine, long startedMs, RobinPrefs prefs) {
        try {
            int code = proc.waitFor();
            if (stopping) return;

            long aliveMs = System.currentTimeMillis() - startedMs;
            if (aliveMs > 30_000L) {
                crashCount = 0;
            }

            if (prefs.isAutoRestart() && crashCount < MAX_AUTO_RESTARTS) {
                crashCount++;
                long delayMs = crashCount == 1 ? 1500L : (crashCount == 2 ? 3000L : 6000L);
                appendLog("[watchdog] 进程退出 (code=" + code + ")，" + delayMs + "ms 后第 " + crashCount + " 次自动重启...");
                publishState(STATE_STARTING, "进程异常退出，正在第 " + crashCount + " 次自动重启...");
                Thread.sleep(delayMs);
                if (!stopping) {
                    startGatewayAsync();
                }
                return;
            }

            String msg = "网关进程意外退出 (code=" + code + ")";
            if (lastLine[0] != null && !lastLine[0].isEmpty()) {
                msg = msg + ": " + lastLine[0];
            }
            publishState(STATE_ERROR, msg);
            releaseWakeLock();
            stopForegroundCompat();
            stopSelf();
        } catch (InterruptedException ignored) {
        }
    }

    private boolean waitUntilHealthy(Process proc, String baseUrl, int attempts, long sleepMs) {
        for (int i = 0; i < attempts; i++) {
            if (stopping || !proc.isAlive()) {
                return false;
            }
            if (probeHealthz(baseUrl)) {
                return true;
            }
            try {
                Thread.sleep(sleepMs);
            } catch (InterruptedException e) {
                return false;
            }
        }
        return false;
    }

    private boolean probeHealthz(String baseUrl) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(baseUrl + "/healthz");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(600);
            conn.setReadTimeout(600);
            conn.setRequestMethod("GET");
            return conn.getResponseCode() == 200;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void stopGatewayInternal() {
        stopping = true;
        runningSinceMs = 0L;
        Process proc;
        synchronized (procLock) {
            proc = gatewayProcess;
            gatewayProcess = null;
        }
        if (proc != null) {
            try {
                proc.destroy();
                if (!proc.waitFor(1200, TimeUnit.MILLISECONDS)) {
                    proc.destroyForcibly();
                }
            } catch (Exception e) {
                try {
                    proc.destroyForcibly();
                } catch (Exception ignored) {
                }
            }
        }
        releaseWakeLock();
        if (currentState != STATE_ERROR) {
            publishState(STATE_STOPPED, "网关已停止");
        }
    }

    private void acquireWakeLockIfNeeded(RobinPrefs prefs) {
        if (!prefs.isWakeLockEnabled()) {
            releaseWakeLock();
            return;
        }
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Robin:GatewayWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } catch (Exception e) {
            Log.w(TAG, "acquireWakeLock error", e);
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {
        }
    }

    private File exportAndroidTrustStorePem() {
        File outFile = new File(getFilesDir(), "android-cacerts.pem");
        File tmpFile = new File(getFilesDir(), "android-cacerts.pem.tmp");
        try {
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
            tmf.init((KeyStore) null);
            int count = 0;
            try (FileOutputStream fos = new FileOutputStream(tmpFile, false)) {
                for (TrustManager tm : tmf.getTrustManagers()) {
                    if (!(tm instanceof X509TrustManager)) {
                        continue;
                    }
                    X509Certificate[] issuers = ((X509TrustManager) tm).getAcceptedIssuers();
                    if (issuers == null) {
                        continue;
                    }
                    for (X509Certificate cert : issuers) {
                        String b64 = Base64.encodeToString(cert.getEncoded(), Base64.DEFAULT);
                        if (!b64.endsWith("\n")) {
                            b64 = b64 + "\n";
                        }
                        String pem = "-----BEGIN CERTIFICATE-----\n" + b64 + "-----END CERTIFICATE-----\n";
                        fos.write(pem.getBytes(StandardCharsets.US_ASCII));
                        count++;
                    }
                }
            }
            if (count > 0) {
                if (outFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    outFile.delete();
                }
                if (tmpFile.renameTo(outFile)) {
                    appendLog("[tls] exported " + count + " Android root CAs");
                    return outFile;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "exportAndroidTrustStorePem error", e);
            appendLog("[tls] export root CAs failed: " + e.getMessage());
        }
        if (tmpFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            tmpFile.delete();
        }
        return outFile.exists() ? outFile : null;
    }

    private String resolveActiveDnsServers() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return "";
            Network active = cm.getActiveNetwork();
            if (active == null) return "";
            LinkProperties lp = cm.getLinkProperties(active);
            if (lp == null || lp.getDnsServers() == null) return "";
            StringBuilder sb = new StringBuilder();
            for (InetAddress addr : lp.getDnsServers()) {
                String host = addr.getHostAddress();
                if (host != null && !host.isEmpty()) {
                    if (sb.length() > 0) sb.append(',');
                    sb.append(host);
                }
            }
            return sb.toString();
        } catch (Exception e) {
            Log.w(TAG, "resolveActiveDnsServers error", e);
            return "";
        }
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel ch = new NotificationChannel(
                        CHANNEL_ID,
                        "Robin 本地网关保活",
                        NotificationManager.IMPORTANCE_LOW
                );
                ch.setDescription("保持 Robin 本地 AI 网关在后台持续运行");
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    private Notification buildNotification(String title, String content) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent openPending = PendingIntent.getActivity(this, 1, openIntent, piFlags);

        Intent copyIntent = new Intent(this, GatewayService.class);
        copyIntent.setAction(ACTION_COPY_V1);
        PendingIntent copyPending = PendingIntent.getService(this, 2, copyIntent, piFlags);

        Intent stopIntent = new Intent(this, GatewayService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(this, 3, stopIntent, piFlags);

        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(this, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(this);
        }
        builder.setSmallIcon(R.drawable.ic_stat_robin)
                .setColor(Color.parseColor("#6D5DF6"))
                .setContentTitle(title)
                .setContentText(content)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openPending)
                .addAction(new Notification.Action.Builder(null, "复制 /v1", copyPending).build())
                .addAction(new Notification.Action.Builder(null, "停止服务", stopPending).build());

        if (runningSinceMs > 0) {
            builder.setWhen(runningSinceMs)
                    .setShowWhen(true)
                    .setUsesChronometer(true);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void promoteToForeground(Notification notif) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notif);
        }
    }

    private void updateNotification(String title, String content) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification(title, content));
        }
    }

    private void stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
    }

    private static void publishState(int state, String msg) {
        currentState = state;
        currentMessage = msg != null ? msg : "";
        MAIN_HANDLER.post(() -> {
            for (StateListener l : LISTENERS) {
                l.onGatewayStateChanged(currentState, currentMessage);
            }
        });
    }
}
