// ============================================================
//  LunarReverie Service Worker
//  v14：HTML 网络优先 + Web Push 锁屏通知；通知展示后通知页面去重
// ============================================================

const CACHE_NAME = 'lunar-reverie-v14';
const STATIC_ASSETS = [
    '/manifest.json',
    '/icon.PNG'
];

self.addEventListener('install', function(event) {
    event.waitUntil(
        caches.open(CACHE_NAME).then(function(cache) {
            return cache.addAll(STATIC_ASSETS).catch(function(e) {
                console.warn('部分静态资源缓存失败:', e);
            });
        })
    );
    self.skipWaiting();
});

self.addEventListener('activate', function(event) {
    event.waitUntil(
        caches.keys().then(function(names) {
            return Promise.all(
                names.filter(function(name) { return name !== CACHE_NAME; })
                     .map(function(name) { return caches.delete(name); })
            );
        })
    );
    self.clients.claim();
});

// ===== Web Push：服务器推来的消息在锁屏/通知中心显示 =====
self.addEventListener('push', function(event) {
    var data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch (e) {
        data = { body: event.data ? event.data.text() : '' };
    }
    var title = data.title || 'LunarReverie';
    var body = data.body || '她给你发消息了。';
    var notifyTag = data.tag || ('lunar-reverie-' + Date.now());
    event.waitUntil(
        self.registration.showNotification(title, {
            body: body,
            icon: '/icon.PNG',
            badge: '/icon.PNG',
            tag: notifyTag,
            data: { url: data.url || '/index.html' },
            renotify: true
        }).then(function() {
            // 通知已由系统展示：告诉前台页面，避免页面轮询又弹一次站内提示
            return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
                (clientList || []).forEach(function(c) {
                    try {
                        c.postMessage({ type: 'lunar-push-shown', roleId: data.roleId || '', tag: notifyTag });
                    } catch (e) {}
                });
            });
        })
    );
});

self.addEventListener('notificationclick', function(event) {
    event.notification.close();
    var targetUrl = (event.notification.data && event.notification.data.url) || '/index.html';
    try { targetUrl = new URL(targetUrl, self.location.origin).href; } catch (e) { targetUrl = self.location.origin + '/index.html'; }
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
            for (var i = 0; i < clientList.length; i++) {
                var client = clientList[i];
                if ('focus' in client) {
                    try { client.postMessage({ type: 'lunar-push-open', url: targetUrl }); } catch (e) {}
                    return client.focus();
                }
            }
            if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
        })
    );
});

self.addEventListener('fetch', function(event) {
    var url = event.request.url;
    var method = event.request.method;

    if (method !== 'GET' ||
        url.includes('api.deepseek.com') ||
        url.includes('dashscope.aliyuncs.com') ||
        url.includes('aliyuncs.com') ||
        url.includes('/api/') ||
        url.includes('/tmp-img/') ||
        !url.startsWith(self.location.origin)) {
        return;
    }

    var isPage = event.request.mode === 'navigate' ||
                 /(?:^|\/)(?:[^/?#]+\.html)(?:[?#]|$)/.test(url) ||
                 url.indexOf(self.location.origin + '/index.html') === 0 ||
                 url === self.location.origin + '/';

    function usable(resp) {
        if (!resp || resp.status !== 200) return false;
        var len = resp.headers.get('content-length');
        if (len === '0') return false;
        return true;
    }

    // 页面：网络优先，拿不到网再退回缓存。发布后打开就是新版本。
    if (isPage) {
        event.respondWith(
            fetch(event.request, { cache: 'no-store' }).then(function(response) {
                if (usable(response)) {
                    var clone = response.clone();
                    caches.open(CACHE_NAME).then(function(cache) {
                        cache.put(event.request, clone);
                    });
                }
                return response;
            }).catch(function() {
                return caches.match(event.request).then(function(cached) {
                    if (usable(cached)) return cached;
                    return caches.match('/');
                });
            })
        );
        return;
    }

    // 其他静态资源：先缓存后用，同时后台更新
    event.respondWith(
        caches.match(event.request).then(function(cached) {
            var goodCached = usable(cached) ? cached : null;
            var networkFetch = fetch(event.request).then(function(response) {
                if (usable(response)) {
                    var clone = response.clone();
                    caches.open(CACHE_NAME).then(function(cache) {
                        cache.put(event.request, clone);
                    });
                }
                return response;
            }).catch(function() { return goodCached; });
            return goodCached || networkFetch;
        })
    );
});
