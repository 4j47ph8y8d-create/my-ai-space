// ============================================================
//  LunarReverie Service Worker
//  关键原则：只缓存静态资源，API 请求直接放行
// ============================================================

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.keys().then((keyList) => {
      return Promise.all(keyList.map((key) => caches.delete(key)));
    })
  );
});
const CACHE_NAME = 'lunar-reverie-v9';
const STATIC_ASSETS = [
    '/',
    '/manifest.json',
    '/icon.PNG'
];

// 安装：缓存静态资源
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

// 激活：清理旧缓存
self.addEventListener('activate', function(event) {
    event.waitUntil(
        caches.keys().then(function(names) {
            return Promise.all(
                names.filter(function(name) {
                    return name !== CACHE_NAME;
                }).map(function(name) {
                    return caches.delete(name);
                })
            );
        })
    );
    self.clients.claim();
});

// 请求拦截：只缓存静态资源，API 请求全部放行
self.addEventListener('fetch', function(event) {
    var url = event.request.url;
    var method = event.request.method;

    // ⭐ 关键：以下请求全部放行，SW 不拦截
    // 1. 所有非 GET 请求（POST/PUT/DELETE 等）
    // 2. 阿里云百炼（图片生成）
    // 3. DeepSeek API
    // 4. 同域的 /api/ 路径（你的后端）
    // 5. 所有跨域请求
    // 6. 阿里云 OSS（图片下载）
    if (method !== 'GET' ||
        url.includes('api.deepseek.com') ||
        url.includes('dashscope.aliyuncs.com') ||
        url.includes('aliyuncs.com') ||
        url.includes('/api/') ||
        url.includes('/tmp-img/') ||
        !url.startsWith(self.location.origin)) {
        return;  // 不调用 respondWith，浏览器直接请求
    }

    // 静态资源：stale-while-revalidate —— 先返回本地缓存（秒开），同时后台拉新更新缓存；无缓存再走网络
    event.respondWith(
        caches.match(event.request).then(function(cached) {
            var networkFetch = fetch(event.request).then(function(response) {
                if (response && response.status === 200) {
                    var responseClone = response.clone();
                    caches.open(CACHE_NAME).then(function(cache) {
                        cache.put(event.request, responseClone);
                    });
                }
                return response;
            }).catch(function() { return cached; });
            return cached || networkFetch;
        })
    );
});
