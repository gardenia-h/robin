package com.robin.neko;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Robin 主界面：
 * - 紫蓝白 Gemini 猫娘主题原生顶栏（猫娘头像 + 状态指示 + /v1 复制 + 设置 + 启停）
 * - 内嵌移动端 WebView 管理台（零外部 CDN，主题与状态栏同步）
 * - 原生五段式底部导航栏（猫爪概览 / 账号 / 星芒模型 / 密钥 / 运维）
 */
public class MainActivity extends Activity implements GatewayService.StateListener {

    private static final int REQ_POST_NOTIFICATIONS = 1001;
    private static final int REQ_FILE_CHOOSER = 1002;
    private static final String PREFS_RUNTIME = "robin_runtime";
    private static final String KEY_WEB_VER_CODE = "web_version_code";
    private static final String KEY_WEB_VER_NAME = "web_version_name";

    private int colorBg = Color.parseColor("#F4F6FF");
    private int colorTop = Color.parseColor("#FFFFFF");
    private int colorNav = Color.parseColor("#FFFFFF");
    private int colorSurface = Color.parseColor("#EEF2FF");
    private int colorBorder = Color.parseColor("#DCE2FF");
    private int colorInk = Color.parseColor("#1E1B4B");
    private int colorMuted = Color.parseColor("#646A8E");
    private int colorAccent = Color.parseColor("#6D5DF6");
    private int colorAccentInk = Color.parseColor("#FFFFFF");
    private int colorAccent2 = Color.parseColor("#4F8BFF");
    private int colorWarn = Color.parseColor("#D97706");
    private int colorErr = Color.parseColor("#E11D48");
    private boolean isLightTheme = true;

    private RobinPrefs prefs;
    private boolean upgradedWebCacheCleared = false;
    private long appVersionCode = 0L;

    private LinearLayout rootLayout;
    private LinearLayout topBar;
    private View topDivider;
    private View bottomDivider;
    private LinearLayout bottomNav;

    private View statusDot;
    private TextView statusTitle;
    private TextView statusSub;
    private Button btnCopyV1;
    private Button btnConfig;
    private Button btnToggle;

    private WebView webView;
    private LinearLayout placeholderBox;
    private TextView placeholderTitle;
    private TextView placeholderDesc;
    private Button btnPlaceholderStart;
    private Button btnPlaceholderConfig;
    private Button btnPlaceholderLogs;

    private static final String[] TAB_IDS = {"chat", "overview", "accounts", "models", "ops"};
    private static final String[] TAB_LABELS = {"对话", "概览", "账号", "模型", "运维"};
    private static final int[] TAB_ICONS = {
            R.drawable.ic_nav_chat,
            R.drawable.ic_nav_overview,
            R.drawable.ic_nav_accounts,
            R.drawable.ic_nav_models,
            R.drawable.ic_nav_ops
    };

    private final List<LinearLayout> navItems = new ArrayList<>();
    private final List<ImageView> navIcons = new ArrayList<>();
    private final List<TextView> navLabels = new ArrayList<>();
    private String activeTab = "chat";
    private boolean webLoaded = false;
    private ValueCallback<Uri[]> fileUploadCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = new RobinPrefs(this);
        buildUI();
        applySystemBarColors("#FFFFFF", "#FFFFFF", true);
        requestNotificationPermissionIfNeeded();

        if (prefs.isAutoStart() && GatewayService.getState() == GatewayService.STATE_STOPPED) {
            GatewayService.startGateway(this);
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        GatewayService.addListener(this);
        onGatewayStateChanged(GatewayService.getState(), GatewayService.getMessage());
    }

    @Override
    protected void onStop() {
        GatewayService.removeListener(this);
        super.onStop();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.getVisibility() == View.VISIBLE && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        moveTaskToBack(true);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER) {
            if (fileUploadCallback != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    if (data.getClipData() != null) {
                        int count = data.getClipData().getItemCount();
                        results = new Uri[count];
                        for (int i = 0; i < count; i++) {
                            results[i] = data.getClipData().getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[]{data.getData()};
                    }
                }
                fileUploadCallback.onReceiveValue(results);
                fileUploadCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
            }
        }
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private GradientDrawable makeBox(int fill, int stroke, int strokeDp, int radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(fill);
        d.setCornerRadius(dp(radiusDp));
        if (strokeDp > 0) {
            d.setStroke(dp(strokeDp), stroke);
        }
        return d;
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void buildUI() {
        rootLayout = new LinearLayout(this);
        rootLayout.setOrientation(LinearLayout.VERTICAL);
        rootLayout.setBackgroundColor(colorBg);
        rootLayout.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 顶部原生控制栏（含 Gemini 猫娘头像 + 实时状态点）
        topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(colorTop);
        topBar.setPadding(dp(12), dp(8), dp(12), dp(8));

        FrameLayout avatarWrap = new FrameLayout(this);
        LinearLayout.LayoutParams avatarWrapLp = new LinearLayout.LayoutParams(dp(34), dp(34));
        avatarWrapLp.setMarginEnd(dp(8));
        avatarWrap.setLayoutParams(avatarWrapLp);

        ImageView topAvatar = new ImageView(this);
        topAvatar.setImageResource(R.drawable.ic_mascot_avatar);
        topAvatar.setScaleType(ImageView.ScaleType.CENTER_CROP);
        topAvatar.setLayoutParams(new FrameLayout.LayoutParams(dp(32), dp(32), Gravity.CENTER));
        avatarWrap.addView(topAvatar);

        statusDot = new View(this);
        FrameLayout.LayoutParams dotLp = new FrameLayout.LayoutParams(dp(10), dp(10), Gravity.BOTTOM | Gravity.END);
        statusDot.setLayoutParams(dotLp);
        statusDot.setBackground(makeBox(colorMuted, colorTop, 1, 5));
        avatarWrap.addView(statusDot);
        topBar.addView(avatarWrap);

        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        titleCol.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        titleCol.setOnClickListener(v -> showNativeConfigDialog());

        statusTitle = new TextView(this);
        statusTitle.setText("Robin");
        statusTitle.setTextColor(colorInk);
        statusTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        statusTitle.setTypeface(Typeface.DEFAULT_BOLD);
        titleCol.addView(statusTitle);

        statusSub = new TextView(this);
        statusSub.setText(prefs.getDisplayAddress() + " ✎");
        statusSub.setTextColor(colorMuted);
        statusSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        statusSub.setTypeface(Typeface.MONOSPACE);
        titleCol.addView(statusSub);
        topBar.addView(titleCol);

        btnCopyV1 = makeTopButton("复制 /v1", colorSurface, colorAccent2, 6);
        btnCopyV1.setOnClickListener(v -> copyToClipboard(prefs.getLocalV1Url(), "已复制 " + prefs.getLocalV1Url()));
        topBar.addView(btnCopyV1);

        btnConfig = makeTopButton("⚙", colorSurface, colorInk, 6);
        btnConfig.setOnClickListener(v -> showNativeConfigDialog());
        topBar.addView(btnConfig);

        btnToggle = makeTopButton("启动", colorAccent, colorAccentInk, 0);
        btnToggle.setOnClickListener(v -> toggleGateway());
        topBar.addView(btnToggle);

        rootLayout.addView(topBar);

        topDivider = new View(this);
        topDivider.setBackgroundColor(colorBorder);
        topDivider.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
        rootLayout.addView(topDivider);

        // 中部主容器
        FrameLayout body = new FrameLayout(this);
        body.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        webView = new WebView(this);
        webView.setBackgroundColor(colorBg);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        configureWebView(webView);
        webView.setVisibility(View.INVISIBLE);
        body.addView(webView);

        placeholderBox = new LinearLayout(this);
        placeholderBox.setOrientation(LinearLayout.VERTICAL);
        placeholderBox.setGravity(Gravity.CENTER);
        placeholderBox.setBackgroundColor(colorBg);
        placeholderBox.setPadding(dp(28), dp(24), dp(28), dp(24));
        placeholderBox.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        ImageView holderAvatar = new ImageView(this);
        holderAvatar.setImageResource(R.drawable.ic_mascot_avatar);
        holderAvatar.setScaleType(ImageView.ScaleType.CENTER_CROP);
        LinearLayout.LayoutParams holderAvLp = new LinearLayout.LayoutParams(dp(84), dp(84));
        holderAvLp.bottomMargin = dp(14);
        holderAvatar.setLayoutParams(holderAvLp);
        placeholderBox.addView(holderAvatar);

        placeholderTitle = new TextView(this);
        placeholderTitle.setText("Robin 网关启动中...");
        placeholderTitle.setTextColor(colorInk);
        placeholderTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        placeholderTitle.setTypeface(Typeface.DEFAULT_BOLD);
        placeholderTitle.setGravity(Gravity.CENTER);
        placeholderBox.addView(placeholderTitle);

        placeholderDesc = new TextView(this);
        placeholderDesc.setText("监听地址: " + prefs.getLocalBaseUrl());
        placeholderDesc.setTextColor(colorMuted);
        placeholderDesc.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        placeholderDesc.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams descLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        descLp.topMargin = dp(8);
        descLp.bottomMargin = dp(18);
        placeholderDesc.setLayoutParams(descLp);
        placeholderBox.addView(placeholderDesc);

        btnPlaceholderStart = new Button(this);
        btnPlaceholderStart.setText("启动本地网关");
        btnPlaceholderStart.setAllCaps(false);
        btnPlaceholderStart.setTextColor(colorAccentInk);
        btnPlaceholderStart.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btnPlaceholderStart.setTypeface(Typeface.DEFAULT_BOLD);
        btnPlaceholderStart.setPadding(dp(22), dp(10), dp(22), dp(10));
        btnPlaceholderStart.setBackground(makeBox(colorAccent, colorBorder, 1, 10));
        btnPlaceholderStart.setOnClickListener(v -> GatewayService.startGateway(this));
        btnPlaceholderStart.setVisibility(View.GONE);
        placeholderBox.addView(btnPlaceholderStart);

        btnPlaceholderConfig = new Button(this);
        btnPlaceholderConfig.setText("修改网关地址");
        btnPlaceholderConfig.setAllCaps(false);
        btnPlaceholderConfig.setTextColor(colorAccent2);
        btnPlaceholderConfig.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        btnPlaceholderConfig.setTypeface(Typeface.DEFAULT_BOLD);
        btnPlaceholderConfig.setPadding(dp(18), dp(8), dp(18), dp(8));
        btnPlaceholderConfig.setBackground(makeBox(colorSurface, colorBorder, 1, 10));
        LinearLayout.LayoutParams cfgBtnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cfgBtnLp.topMargin = dp(10);
        btnPlaceholderConfig.setLayoutParams(cfgBtnLp);
        btnPlaceholderConfig.setOnClickListener(v -> showNativeConfigDialog());
        btnPlaceholderConfig.setVisibility(View.GONE);
        placeholderBox.addView(btnPlaceholderConfig);

        btnPlaceholderLogs = new Button(this);
        btnPlaceholderLogs.setText("查看启动日志");
        btnPlaceholderLogs.setAllCaps(false);
        btnPlaceholderLogs.setTextColor(colorInk);
        btnPlaceholderLogs.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        btnPlaceholderLogs.setPadding(dp(18), dp(8), dp(18), dp(8));
        btnPlaceholderLogs.setBackground(makeBox(colorSurface, colorBorder, 1, 10));
        LinearLayout.LayoutParams logBtnLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        logBtnLp.topMargin = dp(10);
        btnPlaceholderLogs.setLayoutParams(logBtnLp);
        btnPlaceholderLogs.setOnClickListener(v -> showLogsDialog());
        btnPlaceholderLogs.setVisibility(View.GONE);
        placeholderBox.addView(btnPlaceholderLogs);

        body.addView(placeholderBox);
        rootLayout.addView(body);

        // 底部原生 5 Tab 导航栏
        bottomDivider = new View(this);
        bottomDivider.setBackgroundColor(colorBorder);
        bottomDivider.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1)));
        rootLayout.addView(bottomDivider);

        bottomNav = new LinearLayout(this);
        bottomNav.setOrientation(LinearLayout.HORIZONTAL);
        bottomNav.setBackgroundColor(colorNav);
        bottomNav.setPadding(dp(6), dp(6), dp(6), dp(6));
        bottomNav.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        navItems.clear();
        navIcons.clear();
        navLabels.clear();
        for (int i = 0; i < TAB_IDS.length; i++) {
            final String tabId = TAB_IDS[i];
            LinearLayout item = new LinearLayout(this);
            item.setOrientation(LinearLayout.VERTICAL);
            item.setGravity(Gravity.CENTER);
            item.setPadding(dp(4), dp(5), dp(4), dp(5));
            LinearLayout.LayoutParams itemLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            itemLp.setMargins(dp(2), 0, dp(2), 0);
            item.setLayoutParams(itemLp);

            ImageView iv = new ImageView(this);
            iv.setImageResource(TAB_ICONS[i]);
            iv.setLayoutParams(new LinearLayout.LayoutParams(dp(20), dp(20)));
            item.addView(iv);

            TextView tv = new TextView(this);
            tv.setText(TAB_LABELS[i]);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            tv.setGravity(Gravity.CENTER);
            LinearLayout.LayoutParams tvLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            tvLp.topMargin = dp(2);
            tv.setLayoutParams(tvLp);
            item.addView(tv);

            item.setOnClickListener(v -> selectBottomTab(tabId, true));
            navItems.add(item);
            navIcons.add(iv);
            navLabels.add(tv);
            bottomNav.addView(item);
        }
        rootLayout.addView(bottomNav);
        setContentView(rootLayout);
        refreshBottomNavColors();
    }

    private Button makeTopButton(String text, int bg, int fg, int marginEndDp) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextColor(fg);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setPadding(dp(10), dp(4), dp(10), dp(4));
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setBackground(makeBox(bg, colorBorder, 1, 8));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(32));
        if (marginEndDp > 0) lp.setMarginEnd(dp(6));
        b.setLayoutParams(lp);
        return b;
    }

    private void selectBottomTab(String tabId, boolean notifyWeb) {
        activeTab = tabId;
        refreshBottomNavColors();
        if (notifyWeb && webView != null && webLoaded) {
            webView.evaluateJavascript("window.RobinApp && window.RobinApp.switchTab('" + tabId + "')", null);
        }
    }

    private void refreshBottomNavColors() {
        for (int i = 0; i < TAB_IDS.length; i++) {
            boolean selected = TAB_IDS[i].equals(activeTab);
            int tint = selected ? colorAccent : colorMuted;
            navIcons.get(i).setColorFilter(tint);
            navLabels.get(i).setTextColor(tint);
            navLabels.get(i).setTypeface(null, selected ? Typeface.BOLD : Typeface.NORMAL);
            if (selected) {
                navItems.get(i).setBackground(makeBox(colorSurface, colorBorder, 1, 10));
            } else {
                navItems.get(i).setBackground(null);
            }
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void configureWebView(WebView wv) {
        CookieManager.getInstance().setAcceptCookie(true);
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setTextZoom(100);
        clearWebCacheOnUpgradeIfNeeded(wv);

        wv.addJavascriptInterface(new AndroidBridge(), "RobinAndroid");

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isExternalUrl(uri)) {
                    openInSystemBrowser(uri.toString());
                    return true;
                }
                return false;
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                if (url != null && isExternalUrl(Uri.parse(url))) {
                    openInSystemBrowser(url);
                    return true;
                }
                return false;
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                WebView.HitTestResult hit = view.getHitTestResult();
                if (hit != null && hit.getExtra() != null && isExternalUrl(Uri.parse(hit.getExtra()))) {
                    openInSystemBrowser(hit.getExtra());
                    return false;
                }
                WebView tmp = new WebView(MainActivity.this);
                tmp.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                        if (req != null && req.getUrl() != null) {
                            openInSystemBrowser(req.getUrl().toString());
                        }
                        v.destroy();
                        return true;
                    }

                    @Override
                    @SuppressWarnings("deprecation")
                    public boolean shouldOverrideUrlLoading(WebView v, String url) {
                        if (url != null) {
                            openInSystemBrowser(url);
                        }
                        v.destroy();
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(tmp);
                resultMsg.sendToTarget();
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                    fileUploadCallback = null;
                }
                fileUploadCallback = filePathCallback;
                try {
                    Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("image/*");
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(Intent.createChooser(intent, "选择图片"), REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    fileUploadCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开相册选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
            }
        });
    }

    private boolean isExternalUrl(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return false;
        String host = uri.getHost();
        if (host == null) return false;
        String cleanConnect = prefs.getConnectHost();
        if (cleanConnect.startsWith("[") && cleanConnect.endsWith("]")) {
            cleanConnect = cleanConnect.substring(1, cleanConnect.length() - 1);
        }
        String lanIp = RobinPrefs.getLanIpv4Address();
        return !("127.0.0.1".equals(host)
                || "localhost".equalsIgnoreCase(host)
                || "::1".equals(host)
                || prefs.getBindHost().equalsIgnoreCase(host)
                || cleanConnect.equalsIgnoreCase(host)
                || (!lanIp.isEmpty() && lanIp.equals(host)));
    }

    private void openInSystemBrowser(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开系统浏览器，请复制链接后手动打开", Toast.LENGTH_LONG).show();
        }
    }

    private void copyToClipboard(String text, String toastMsg) {
        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("Robin", text));
            if (toastMsg != null && !toastMsg.isEmpty()) {
                Toast.makeText(this, toastMsg, Toast.LENGTH_SHORT).show();
            }
        }
    }

    private String readClipboardText() {
        final String[] out = new String[]{""};
        final CountDownLatch latch = new CountDownLatch(1);
        runOnUiThread(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null && cm.hasPrimaryClip() && cm.getPrimaryClip() != null && cm.getPrimaryClip().getItemCount() > 0) {
                    CharSequence cs = cm.getPrimaryClip().getItemAt(0).coerceToText(this);
                    if (cs != null) out[0] = cs.toString();
                }
            } catch (Exception ignored) {
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
        }
        return out[0];
    }

    private void showLogsDialog() {
        ScrollView sv = new ScrollView(this);
        sv.setPadding(dp(14), dp(10), dp(14), dp(10));
        TextView tv = new TextView(this);
        tv.setText(GatewayService.getRecentLogs());
        tv.setTypeface(Typeface.MONOSPACE);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        tv.setTextIsSelectable(true);
        sv.addView(tv);

        new AlertDialog.Builder(this)
                .setTitle("Robin 启动日志")
                .setView(sv)
                .setPositiveButton("复制全部", (d, w) -> copyToClipboard(GatewayService.getRecentLogs(), "已复制启动日志"))
                .setNegativeButton("关闭", null)
                .show();
    }

    private void showNativeConfigDialog() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(18), dp(12), dp(18), dp(6));

        TextView lblHost = new TextView(this);
        lblHost.setText("监听地址 (支持 IP / 0.0.0.0 或 host:port)");
        lblHost.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        box.addView(lblHost);

        EditText etHost = new EditText(this);
        etHost.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        etHost.setText(prefs.getBindHost());
        etHost.setHint("127.0.0.1 或 0.0.0.0");
        box.addView(etHost);

        LinearLayout presetRow = new LinearLayout(this);
        presetRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams prLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        prLp.topMargin = dp(4);
        prLp.bottomMargin = dp(10);
        presetRow.setLayoutParams(prLp);

        Button bLocal = makePresetChip("127.0.0.1", () -> etHost.setText("127.0.0.1"));
        Button bAll = makePresetChip("0.0.0.0", () -> etHost.setText("0.0.0.0"));
        presetRow.addView(bLocal);
        presetRow.addView(bAll);
        String lanIp = RobinPrefs.getLanIpv4Address();
        if (!lanIp.isEmpty()) {
            presetRow.addView(makePresetChip(lanIp, () -> etHost.setText(lanIp)));
        }
        box.addView(presetRow);

        TextView lblPort = new TextView(this);
        lblPort.setText("监听端口 (1024 - 65535)");
        lblPort.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        box.addView(lblPort);

        EditText etPort = new EditText(this);
        etPort.setInputType(InputType.TYPE_CLASS_NUMBER);
        etPort.setText(String.valueOf(prefs.getPort()));
        box.addView(etPort);

        CheckBox cbAutoStart = new CheckBox(this);
        cbAutoStart.setText("打开 App 时自动启动网关");
        cbAutoStart.setChecked(prefs.isAutoStart());
        box.addView(cbAutoStart);

        CheckBox cbAutoRestart = new CheckBox(this);
        cbAutoRestart.setText("网关异常退出时自动重启（最多 3 次）");
        cbAutoRestart.setChecked(prefs.isAutoRestart());
        box.addView(cbAutoRestart);

        CheckBox cbWakeLock = new CheckBox(this);
        cbWakeLock.setText("持有后台部分唤醒锁 (WakeLock)");
        cbWakeLock.setChecked(prefs.isWakeLockEnabled());
        box.addView(cbWakeLock);

        new AlertDialog.Builder(this)
                .setTitle("修改本地网关地址与设置")
                .setView(box)
                .setPositiveButton("保存并重启", (d, w) -> {
                    String rawHost = etHost.getText().toString().trim();
                    String rawPort = etPort.getText().toString().trim();

                    // 支持直接在地址框输入 host:port
                    if (rawHost.startsWith("http://")) rawHost = rawHost.substring(7);
                    else if (rawHost.startsWith("https://")) rawHost = rawHost.substring(8);
                    int slash = rawHost.indexOf('/');
                    if (slash >= 0) rawHost = rawHost.substring(0, slash);
                    int colon = rawHost.lastIndexOf(':');
                    if (colon > 0 && !rawHost.contains("]") && rawHost.indexOf(':') == colon) {
                        String maybePort = rawHost.substring(colon + 1).trim();
                        if (maybePort.matches("\\d+")) {
                            rawPort = maybePort;
                            rawHost = rawHost.substring(0, colon).trim();
                        }
                    }

                    if (!RobinPrefs.isValidHost(rawHost)) {
                        Toast.makeText(this, "监听地址格式无效，未保存", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    int port;
                    try {
                        port = Integer.parseInt(rawPort);
                    } catch (Exception e) {
                        Toast.makeText(this, "端口必须是数字，未保存", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    if (port < 1024 || port > 65535) {
                        Toast.makeText(this, "端口范围需在 1024 - 65535，未保存", Toast.LENGTH_SHORT).show();
                        return;
                    }

                    prefs.setBindHost(rawHost);
                    prefs.setPort(port);
                    prefs.setAutoStart(cbAutoStart.isChecked());
                    prefs.setAutoRestart(cbAutoRestart.isChecked());
                    prefs.setWakeLockEnabled(cbWakeLock.isChecked());
                    webLoaded = false;
                    GatewayService.restartGateway(this);
                })
                .setNeutralButton("电池优化", (d, w) -> openBatteryOptimizationSettings())
                .setNegativeButton("取消", null)
                .show();
    }

    private Button makePresetChip(String text, Runnable onClick) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        b.setPadding(dp(8), dp(2), dp(8), dp(2));
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setTextColor(colorAccent);
        b.setBackground(makeBox(colorSurface, colorBorder, 1, 6));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(28));
        lp.setMarginEnd(dp(6));
        b.setLayoutParams(lp);
        b.setOnClickListener(v -> onClick.run());
        return b;
    }

    @SuppressLint("BatteryLife")
    private void openBatteryOptimizationSettings() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())) {
                Toast.makeText(this, "Robin 已在电池优化白名单中", Toast.LENGTH_SHORT).show();
                return;
            }
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception ignored) {
                Toast.makeText(this, "请在系统设置中手动关闭电池优化", Toast.LENGTH_SHORT).show();
            }
        }
    }

    private void applySystemBarColors(String topHex, String navHex, boolean lightIcons) {
        try {
            colorTop = Color.parseColor(topHex);
            colorNav = Color.parseColor(navHex);
            isLightTheme = lightIcons;

            if ("#161938".equalsIgnoreCase(topHex)) {
                // neko-night (深紫蓝星空)
                colorBg = Color.parseColor("#11132B");
                colorSurface = Color.parseColor("#242954");
                colorBorder = Color.parseColor("#32386B");
                colorInk = Color.parseColor("#F5F7FF");
                colorMuted = Color.parseColor("#9CA3D4");
                colorAccent = Color.parseColor("#8B7BFF");
                colorAccentInk = Color.parseColor("#0F1229");
                colorAccent2 = Color.parseColor("#60A5FA");
                colorErr = Color.parseColor("#FB7185");
            } else if ("#FAF8FF".equalsIgnoreCase(topHex)) {
                // lavender-mist (薰衣草轻白)
                colorBg = Color.parseColor("#F7F3FF");
                colorSurface = Color.parseColor("#F0E9FF");
                colorBorder = Color.parseColor("#E2D5FF");
                colorInk = Color.parseColor("#2E1065");
                colorMuted = Color.parseColor("#6D5B8E");
                colorAccent = Color.parseColor("#7C3AED");
                colorAccentInk = Color.WHITE;
                colorAccent2 = Color.parseColor("#4F8BFF");
                colorErr = Color.parseColor("#E11D48");
            } else {
                // gemini-neko (紫蓝白默认)
                colorBg = Color.parseColor("#F4F6FF");
                colorSurface = Color.parseColor("#EEF2FF");
                colorBorder = Color.parseColor("#DCE2FF");
                colorInk = Color.parseColor("#1E1B4B");
                colorMuted = Color.parseColor("#646A8E");
                colorAccent = Color.parseColor("#6D5DF6");
                colorAccentInk = Color.WHITE;
                colorAccent2 = Color.parseColor("#4F8BFF");
                colorErr = Color.parseColor("#E11D48");
            }

            rootLayout.setBackgroundColor(colorBg);
            topBar.setBackgroundColor(colorTop);
            bottomNav.setBackgroundColor(colorNav);
            topDivider.setBackgroundColor(colorBorder);
            bottomDivider.setBackgroundColor(colorBorder);
            statusTitle.setTextColor(colorInk);
            btnCopyV1.setBackground(makeBox(colorSurface, colorBorder, 1, 8));
            btnCopyV1.setTextColor(colorAccent2);
            btnConfig.setBackground(makeBox(colorSurface, colorBorder, 1, 8));
            btnConfig.setTextColor(colorInk);
            placeholderBox.setBackgroundColor(colorBg);
            placeholderTitle.setTextColor(colorInk);
            placeholderDesc.setTextColor(colorMuted);
            refreshBottomNavColors();

            Window window = getWindow();
            window.setStatusBarColor(colorTop);
            window.setNavigationBarColor(colorNav);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController ctrl = window.getInsetsController();
                if (ctrl != null) {
                    int flags = lightIcons
                            ? (WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS)
                            : 0;
                    ctrl.setSystemBarsAppearance(flags,
                            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
                }
            } else {
                int vis = window.getDecorView().getSystemUiVisibility();
                if (lightIcons) {
                    vis |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                } else {
                    vis &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                }
                window.getDecorView().setSystemUiVisibility(vis);
            }
            onGatewayStateChanged(GatewayService.getState(), GatewayService.getMessage());
        } catch (Exception ignored) {
        }
    }

    private void toggleGateway() {
        int st = GatewayService.getState();
        if (st == GatewayService.STATE_RUNNING || st == GatewayService.STATE_STARTING) {
            GatewayService.stopGateway(this);
        } else {
            GatewayService.startGateway(this);
        }
    }

    @Override
    public void onGatewayStateChanged(int state, String message) {
        String displayAddr = prefs.getDisplayAddress();
        String baseUrl = prefs.getLocalBaseUrl();
        String v1Url = prefs.getLocalV1Url();

        switch (state) {
            case GatewayService.STATE_RUNNING:
                statusDot.setBackground(makeBox(colorAccent, colorTop, 1, 5));
                String lan = prefs.isLanEnabled() ? RobinPrefs.getLanIpv4Address() : "";
                statusSub.setText((!lan.isEmpty() ? ("运行中 · " + lan + ":" + prefs.getPort()) : ("运行中 · " + displayAddr)) + " ✎");
                statusSub.setTextColor(colorAccent);
                btnToggle.setText("停止");
                btnToggle.setTextColor(Color.WHITE);
                btnToggle.setBackground(makeBox(colorErr, colorBorder, 1, 8));
                btnToggle.setEnabled(true);

                placeholderBox.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
                if (!webLoaded) {
                    webLoaded = true;
                    String url = baseUrl + "/";
                    if (upgradedWebCacheCleared && appVersionCode > 0) {
                        url = baseUrl + "/?v=" + appVersionCode;
                        upgradedWebCacheCleared = false;
                    }
                    webView.loadUrl(url);
                }
                break;

            case GatewayService.STATE_STARTING:
                statusDot.setBackground(makeBox(colorWarn, colorTop, 1, 5));
                statusSub.setText(message != null && !message.isEmpty() ? message : "正在启动...");
                statusSub.setTextColor(colorWarn);
                btnToggle.setText("启动中");
                btnToggle.setEnabled(false);

                placeholderTitle.setText("Robin 网关启动中...");
                placeholderDesc.setText("正在拉起本地网关 " + displayAddr + "\n请稍候 1~2 秒");
                btnPlaceholderStart.setVisibility(View.GONE);
                btnPlaceholderConfig.setVisibility(View.GONE);
                btnPlaceholderLogs.setVisibility(View.GONE);
                placeholderBox.setVisibility(View.VISIBLE);
                webView.setVisibility(View.INVISIBLE);
                break;

            case GatewayService.STATE_ERROR:
                webLoaded = false;
                statusDot.setBackground(makeBox(colorErr, colorTop, 1, 5));
                statusSub.setText("启动异常 · " + displayAddr + " ✎");
                statusSub.setTextColor(colorErr);
                btnToggle.setText("启动");
                btnToggle.setTextColor(colorAccentInk);
                btnToggle.setBackground(makeBox(colorAccent, colorBorder, 1, 8));
                btnToggle.setEnabled(true);

                placeholderTitle.setText("本地网关未能启动");
                placeholderDesc.setText(message != null && !message.isEmpty() ? message : "请检查端口占用或地址配置");
                btnPlaceholderStart.setText("重新启动");
                btnPlaceholderStart.setVisibility(View.VISIBLE);
                btnPlaceholderConfig.setVisibility(View.VISIBLE);
                btnPlaceholderLogs.setVisibility(View.VISIBLE);
                placeholderBox.setVisibility(View.VISIBLE);
                webView.setVisibility(View.INVISIBLE);
                break;

            default:
                webLoaded = false;
                statusDot.setBackground(makeBox(colorMuted, colorTop, 1, 5));
                statusSub.setText("已停止 · " + displayAddr + " ✎");
                statusSub.setTextColor(colorMuted);
                btnToggle.setText("启动");
                btnToggle.setTextColor(colorAccentInk);
                btnToggle.setBackground(makeBox(colorAccent, colorBorder, 1, 8));
                btnToggle.setEnabled(true);

                placeholderTitle.setText("Robin 已停止");
                placeholderDesc.setText("点击下方或右上角「启动」拉起本地网关\n接口地址: " + v1Url);
                btnPlaceholderStart.setText("启动本地网关");
                btnPlaceholderStart.setVisibility(View.VISIBLE);
                btnPlaceholderConfig.setVisibility(View.VISIBLE);
                btnPlaceholderLogs.setVisibility(View.GONE);
                placeholderBox.setVisibility(View.VISIBLE);
                webView.setVisibility(View.INVISIBLE);
                break;
        }
    }

    private class AndroidBridge {
        @JavascriptInterface
        public void copyText(String text) {
            runOnUiThread(() -> copyToClipboard(text == null ? "" : text, ""));
        }

        @JavascriptInterface
        public String readClipboard() {
            return readClipboardText();
        }

        @JavascriptInterface
        public void openExternalUrl(String url) {
            if (url != null && !url.trim().isEmpty()) {
                runOnUiThread(() -> openInSystemBrowser(url.trim()));
            }
        }

        @JavascriptInterface
        public void setSystemBarTheme(String topBgHex, String navBgHex, boolean lightIcons) {
            runOnUiThread(() -> applySystemBarColors(topBgHex, navBgHex, lightIcons));
        }

        @JavascriptInterface
        public void onTabChanged(String tabId) {
            if (tabId != null) {
                runOnUiThread(() -> selectBottomTab(tabId, false));
            }
        }

        @JavascriptInterface
        public String getNativeInfo() {
            try {
                JSONObject o = new JSONObject();
                o.put("host", prefs.getBindHost());
                o.put("port", prefs.getPort());
                o.put("displayAddress", prefs.getDisplayAddress());
                o.put("v1Url", prefs.getLocalV1Url());
                o.put("lanEnabled", prefs.isLanEnabled());
                o.put("lanIp", RobinPrefs.getLanIpv4Address());
                o.put("autoStart", prefs.isAutoStart());
                o.put("autoRestart", prefs.isAutoRestart());
                o.put("wakeLock", prefs.isWakeLockEnabled());
                return o.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public String saveListenAddress(String host, int port) {
            try {
                JSONObject res = new JSONObject();
                String cleanHost = host == null ? "" : host.trim();
                if (!RobinPrefs.isValidHost(cleanHost)) {
                    res.put("ok", false);
                    res.put("error", "监听地址格式无效");
                    return res.toString();
                }
                if (port < 1024 || port > 65535) {
                    res.put("ok", false);
                    res.put("error", "端口范围需在 1024 - 65535");
                    return res.toString();
                }
                prefs.setBindHost(cleanHost);
                prefs.setPort(port);
                String nextAddr = prefs.getDisplayAddress();
                runOnUiThread(() -> {
                    webLoaded = false;
                    GatewayService.restartGateway(MainActivity.this);
                });
                res.put("ok", true);
                res.put("address", nextAddr);
                return res.toString();
            } catch (Exception e) {
                return "{\"ok\":false,\"error\":\"保存失败\"}";
            }
        }

        @JavascriptInterface
        public void openBatterySettings() {
            runOnUiThread(() -> openBatteryOptimizationSettings());
        }

        @JavascriptInterface
        public void openNativeConfig() {
            runOnUiThread(() -> showNativeConfigDialog());
        }

        @JavascriptInterface
        public void restartGateway() {
            runOnUiThread(() -> {
                webLoaded = false;
                GatewayService.restartGateway(MainActivity.this);
            });
        }

        @JavascriptInterface
        public boolean isAndroidApp() {
            return true;
        }
    }

    private void clearWebCacheOnUpgradeIfNeeded(WebView wv) {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            long curCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? pi.getLongVersionCode() : pi.versionCode;
            String curName = pi.versionName != null ? pi.versionName : "";
            appVersionCode = curCode;

            SharedPreferences rtPrefs = getSharedPreferences(PREFS_RUNTIME, MODE_PRIVATE);
            long prevCode = rtPrefs.getLong(KEY_WEB_VER_CODE, -1L);
            String prevName = rtPrefs.getString(KEY_WEB_VER_NAME, "");
            if (prevCode != curCode || !curName.equals(prevName)) {
                wv.clearCache(true);
                upgradedWebCacheCleared = true;
                rtPrefs.edit()
                        .putLong(KEY_WEB_VER_CODE, curCode)
                        .putString(KEY_WEB_VER_NAME, curName)
                        .apply();
            }
        } catch (Exception ignored) {
        }
    }
}
