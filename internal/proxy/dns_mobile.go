//go:build android || robin_android

package proxy

import (
	"context"
	"crypto/x509"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	_ "time/tzdata"
)

var androidCADirs = []string{
	"/apex/com.android.conscrypt/cacerts",
	"/system/etc/security/cacerts",
	"/data/misc/keychain/certs-added",
	"/data/misc/user/0/cacerts-added",
}

// init 为 Android 无 CGO 纯 Go 二进制注入自定义 DNS 解析器与系统根证书兜底：
// 1. Android 系统不存在 /etc/resolv.conf，默认纯 Go 解析器会退回 [::1]:53 导致域名解析失败。
// 2. 交叉编译使用 GOOS=linux CGO_ENABLED=0 时，标准库默认只读 Linux 路径，需补充 Android 根证书目录。
func init() {
	initAndroidTimezone()
	initAndroidRootCAs()

	servers := collectAndroidDNSServers()
	var rr uint64
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			d := &net.Dialer{Timeout: 4 * time.Second}
			idx := int(atomic.AddUint64(&rr, 1)-1) % len(servers)
			// 优先尝试轮询目标，失败时顺次尝试其余 DNS 服务器。
			var lastErr error
			for i := 0; i < len(servers); i++ {
				target := servers[(idx+i)%len(servers)]
				conn, err := d.DialContext(ctx, network, target)
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			return nil, lastErr
		},
	}
}

func initAndroidTimezone() {
	name := strings.TrimSpace(os.Getenv("ROBIN_TZ_NAME"))
	if name == "" {
		name = strings.TrimSpace(os.Getenv("TZ"))
	}
	if name != "" {
		if loc, err := time.LoadLocation(name); err == nil {
			time.Local = loc
			return
		}
	}
	if offRaw := strings.TrimSpace(os.Getenv("ROBIN_TZ_OFFSET_SEC")); offRaw != "" {
		if off, err := strconv.Atoi(offRaw); err == nil {
			label := name
			if label == "" {
				label = "LOCAL"
			}
			time.Local = time.FixedZone(label, off)
		}
	}
}

func initAndroidRootCAs() {
	if os.Getenv("SSL_CERT_FILE") == "" && os.Getenv("SSL_CERT_DIR") == "" {
		_ = os.Setenv("SSL_CERT_DIR", strings.Join(androidCADirs, ":"))
	}

	pool := x509.NewCertPool()
	loaded := 0
	for _, dir := range androidCADirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			if ent.IsDir() {
				continue
			}
			data, err := os.ReadFile(filepath.Join(dir, ent.Name()))
			if err != nil || len(data) == 0 {
				continue
			}
			if pool.AppendCertsFromPEM(data) {
				loaded++
				continue
			}
			if cert, err := x509.ParseCertificate(data); err == nil {
				pool.AddCert(cert)
				loaded++
			}
		}
	}
	if loaded > 0 {
		func() {
			defer func() { _ = recover() }()
			x509.SetFallbackRoots(pool)
		}()
	}
}

func collectAndroidDNSServers() []string {
	seen := make(map[string]bool)
	var out []string
	add := func(raw string) {
		s := strings.TrimSpace(raw)
		if s == "" {
			return
		}
		if _, _, err := net.SplitHostPort(s); err != nil {
			s = net.JoinHostPort(strings.Trim(s, "[]"), "53")
		}
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	if envDNS := strings.TrimSpace(os.Getenv("ROBIN_DNS_SERVERS")); envDNS != "" {
		for _, item := range strings.Split(envDNS, ",") {
			add(item)
		}
	}
	// 兜底公共 DNS（Clash/v2rayNG TUN 模式会自动劫持 53 端口；直连网络也可正常解析）。
	add("8.8.8.8:53")
	add("1.1.1.1:53")
	add("223.5.5.5:53")
	return out
}
