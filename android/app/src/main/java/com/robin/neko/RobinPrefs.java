package com.robin.neko;

import android.content.Context;
import android.content.SharedPreferences;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Enumeration;
import java.util.regex.Pattern;

/**
 * 轻量本地配置持久化：监听地址、监听端口、局域网共享、自启/崩溃重启与唤醒锁选项。
 */
public final class RobinPrefs {
    private static final String PREF_NAME = "robin_prefs";

    private static final String KEY_HOST = "host";
    private static final String KEY_PORT = "port";
    private static final String KEY_LAN_ENABLED = "lan_enabled";
    private static final String KEY_AUTO_START = "auto_start";
    private static final String KEY_AUTO_RESTART = "auto_restart";
    private static final String KEY_WAKE_LOCK = "wake_lock";

    public static final String DEFAULT_HOST = "127.0.0.1";
    public static final int DEFAULT_PORT = 8787;

    private static final Pattern HOST_PATTERN = Pattern.compile("^[A-Za-z0-9.:_-]+$");

    private final SharedPreferences sp;

    public RobinPrefs(Context context) {
        this.sp = context.getApplicationContext().getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    public int getPort() {
        int p = sp.getInt(KEY_PORT, DEFAULT_PORT);
        if (p < 1024 || p > 65535) {
            return DEFAULT_PORT;
        }
        return p;
    }

    public void setPort(int port) {
        if (port < 1024 || port > 65535) {
            port = DEFAULT_PORT;
        }
        sp.edit().putInt(KEY_PORT, port).apply();
    }

    public static String normalizeHost(String raw) {
        if (raw == null) {
            return DEFAULT_HOST;
        }
        String h = raw.trim();
        if (h.startsWith("http://")) {
            h = h.substring(7);
        } else if (h.startsWith("https://")) {
            h = h.substring(8);
        }
        int slash = h.indexOf('/');
        if (slash >= 0) {
            h = h.substring(0, slash);
        }
        h = h.trim();
        if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
            h = h.substring(1, h.length() - 1).trim();
        }
        if (!isValidHost(h)) {
            return DEFAULT_HOST;
        }
        return h;
    }

    public static boolean isValidHost(String raw) {
        if (raw == null) {
            return false;
        }
        String h = raw.trim();
        if (h.startsWith("http://")) {
            h = h.substring(7);
        } else if (h.startsWith("https://")) {
            h = h.substring(8);
        }
        if (h.startsWith("[") && h.endsWith("]") && h.length() > 2) {
            h = h.substring(1, h.length() - 1).trim();
        }
        if (h.isEmpty() || h.length() > 253) {
            return false;
        }
        return HOST_PATTERN.matcher(h).matches();
    }

    public String getBindHost() {
        if (sp.contains(KEY_HOST)) {
            return normalizeHost(sp.getString(KEY_HOST, DEFAULT_HOST));
        }
        return isLanEnabled() ? "0.0.0.0" : DEFAULT_HOST;
    }

    public void setBindHost(String rawHost) {
        String h = normalizeHost(rawHost);
        boolean lan = "0.0.0.0".equals(h) || "::".equals(h);
        sp.edit()
                .putString(KEY_HOST, h)
                .putBoolean(KEY_LAN_ENABLED, lan)
                .apply();
    }

    public boolean isLanEnabled() {
        if (sp.contains(KEY_HOST)) {
            String h = getBindHost();
            return "0.0.0.0".equals(h) || "::".equals(h);
        }
        return sp.getBoolean(KEY_LAN_ENABLED, false);
    }

    public void setLanEnabled(boolean enabled) {
        sp.edit()
                .putBoolean(KEY_LAN_ENABLED, enabled)
                .putString(KEY_HOST, enabled ? "0.0.0.0" : DEFAULT_HOST)
                .apply();
    }

    public boolean isAutoStart() {
        return sp.getBoolean(KEY_AUTO_START, true);
    }

    public void setAutoStart(boolean enabled) {
        sp.edit().putBoolean(KEY_AUTO_START, enabled).apply();
    }

    public boolean isAutoRestart() {
        return sp.getBoolean(KEY_AUTO_RESTART, true);
    }

    public void setAutoRestart(boolean enabled) {
        sp.edit().putBoolean(KEY_AUTO_RESTART, enabled).apply();
    }

    public boolean isWakeLockEnabled() {
        return sp.getBoolean(KEY_WAKE_LOCK, false);
    }

    public void setWakeLockEnabled(boolean enabled) {
        sp.edit().putBoolean(KEY_WAKE_LOCK, enabled).apply();
    }

    public String getConnectHost() {
        String h = getBindHost();
        if (h.isEmpty() || "0.0.0.0".equals(h)) {
            return DEFAULT_HOST;
        }
        if ("::".equals(h)) {
            return "[::1]";
        }
        if (h.contains(":") && !h.startsWith("[")) {
            return "[" + h + "]";
        }
        return h;
    }

    public String getDisplayAddress() {
        String h = getBindHost();
        if (h.contains(":") && !h.startsWith("[")) {
            h = "[" + h + "]";
        }
        return h + ":" + getPort();
    }

    public String getLocalBaseUrl() {
        return "http://" + getConnectHost() + ":" + getPort();
    }

    public String getLocalV1Url() {
        return getLocalBaseUrl() + "/v1";
    }

    public static String getLanIpv4Address() {
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface iface = ifaces.nextElement();
                if (!iface.isUp() || iface.isLoopback()) {
                    continue;
                }
                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && addr.isSiteLocalAddress()) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return "";
    }
}
