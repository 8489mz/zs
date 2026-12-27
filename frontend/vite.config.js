import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { VitePWA } from 'vite-plugin-pwa';
import { createRequire } from 'node:module';
import { getBuildTag } from './scripts/get-build-tag';
var require = createRequire(import.meta.url);
var pkg = require('./package.json');
export default defineConfig(function (_a) {
    var mode = _a.mode;
    var isDesktop = mode === 'electron' || mode === 'portable' || process.env.ELECTRON === 'true';
    return {
        base: isDesktop ? './' : '/',
        plugins: [
            {
                // INV-SERVICE-WORKER-BUILD-MARKER: the tag is the deployed commit
                // (git short HEAD; CI env / the static version file / timestamp only
                // as fallbacks — see scripts/get-build-tag.ts), so two consecutive
                // deploys never share a worker URL and a dismissed update banner
                // re-shows on the next build. It is injected as a meta tag in
                // index.html, never into a JS bundle: inlining it renamed 361
                // asset files per deploy through the entry-hash cascade. The one
                // reader is src/lib/build-id.ts.
                name: 'app-build-id-meta',
                transformIndexHtml: function () {
                    return [
                        {
                            tag: 'meta',
                            attrs: { name: 'app-build-id', content: getBuildTag({ root: __dirname }) },
                            injectTo: 'head',
                        },
                    ];
                },
            },
            react(),
            VitePWA({
                // INV-PWA-UPDATE-PROMPT: 'prompt', never the automatic registration
                // type: with the automatic type the plugin injects its own registration
                // script that reloads the page the moment the new worker activates — a
                // white-screen reload mid-sale or mid-form.
                // injectRegister: false leaves the manual Workbox registration in
                // src/main.tsx as the single owner and nothing reloads the page.
                // The generated worker itself carries skipWaiting + clientsClaim
                // (workbox options below) so a new worker activates and claims pages
                // immediately instead of sitting in 'waiting': a device stuck on an
                // old broken worker (2026-12-23: precache with no index.html) kept
                // failing offline refresh with the browser dinosaur page because the
                // fixed worker never took over. Activation never reloads the open
                // page; the update banner stays optional. (PERF-11: index.html is
                // served no-cache, so the next fresh navigation picks up the build.)
                registerType: 'prompt',
                injectRegister: false,
                devOptions: { enabled: false },
                manifest: {
                    name: 'Z-ERP - منظومة إدارة الأعمال',
                    short_name: 'Z-ERP',
                    description: 'نظام إدارة المبيعات ونقاط البيع والمخزون والحسابات المتكامل',
                    theme_color: '#170c5c',
                    background_color: '#0f172a',
                    id: '/',
                    display: 'standalone',
                    display_override: ['standalone', 'minimal-ui'],
                    orientation: 'any',
                    start_url: '/',
                    scope: '/',
                    lang: 'ar',
                    dir: 'rtl',
                    icons: [
                        {
                            src: '/logo.png',
                            sizes: '192x192',
                            type: 'image/png',
                            purpose: 'any'
                        },
                        {
                            src: '/logo.png',
                            sizes: '192x192',
                            type: 'image/png',
                            purpose: 'maskable'
                        },
                        {
                            src: '/apple-touch-icon.png',
                            sizes: '512x512',
                            type: 'image/png',
                            purpose: 'any'
                        },
                        {
                            src: '/apple-touch-icon.png',
                            sizes: '512x512',
                            type: 'image/png',
                            purpose: 'maskable'
                        }
                    ],
                    shortcuts: [
                        {
                            name: 'نقطة البيع (الكاشير)',
                            short_name: 'الكاشير',
                            url: '/pos',
                            icons: [{ src: '/logo.png', sizes: '192x192' }]
                        },
                        {
                            name: 'مبيعات الفان والتوزيع',
                            short_name: 'مبيعات الفان',
                            url: '/van-sales',
                            icons: [{ src: '/logo.png', sizes: '192x192' }]
                        },
                        {
                            name: 'بوابة مندوب التوصيل',
                            short_name: 'المندوب',
                            url: '/driver',
                            icons: [{ src: '/logo.png', sizes: '192x192' }]
                        },
                        {
                            name: 'متابعة المالك الحية',
                            short_name: 'لوحة المالك',
                            url: '/owner-companion',
                            icons: [{ src: '/logo.png', sizes: '192x192' }]
                        }
                    ]
                },
                workbox: {
                    globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
                    globIgnores: [
                        'downloads/**',
                        'assets/aistudio/**',
                        'assets/products/**',
                        'test-samples/**',
                        'catalog/**',
                        '*.apk',
                        'test-knockout.html',
                        '**/vendor-pdfjs-*.js',
                        '**/vendor-jspdf-*.js',
                        '**/vendor-xlsx-*.js',
                        '**/vendor-html2canvas-*.js',
                    ],
                    maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
                    skipWaiting: true,
                    clientsClaim: true,
                    cleanupOutdatedCaches: true,
                    navigateFallback: '/index.html',
                    navigateFallbackDenylist: [/^\/api\/.*/, /^\/downloads\/.*/],
                    runtimeCaching: [
                        {
                            urlPattern: /\/(?:van-sales|index\.html)(?:\/|\?.*)?$/i,
                            handler: 'NetworkFirst',
                            options: {
                                cacheName: 'app-shell-fallback-v1',
                                networkTimeoutSeconds: 4,
                                expiration: { maxEntries: 12, maxAgeSeconds: 60 * 60 * 24 * 30 },
                                cacheableResponse: { statuses: [0, 200] },
                            },
                        },
                        {
                            urlPattern: /\/assets\/.*\.(?:js|css|woff2|png|svg|webp|jpg|ico)$/i,
                            handler: 'CacheFirst',
                            options: {
                                cacheName: 'app-static-assets-v1',
                                expiration: { maxEntries: 350, maxAgeSeconds: 60 * 60 * 24 * 60 },
                                cacheableResponse: { statuses: [0, 200] },
                            },
                        },
                        {
                            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
                            handler: 'CacheFirst',
                            options: { cacheName: 'google-fonts-cache', expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 }, cacheableResponse: { statuses: [0, 200] } }
                        },
                        {
                            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
                            handler: 'CacheFirst',
                            options: { cacheName: 'google-fonts-webfonts', expiration: { maxEntries: 30, maxAgeSeconds: 60 * 60 * 24 * 365 }, cacheableResponse: { statuses: [0, 200] } }
                        }
                    ]
                }
            })
        ],
        resolve: { alias: { '@': path.resolve(__dirname, './src') } },
        define: {
            __APP_VERSION__: JSON.stringify(pkg.version),
        },
        server: {
            host: true,
            allowedHosts: true,
            port: 5173,
            proxy: { '/api': { target: process.env.VITE_DEV_BACKEND_URL || 'http://localhost:3101', changeOrigin: true } }
        },
        build: {
            outDir: 'dist',
            emptyOutDir: true,
            rollupOptions: {
                output: {
                    // PERF-5 (ARCHITECTURE_INVARIANTS.md §2.6) — read before editing:
                    // 1. Rollup moves every *unassigned* dependency of a manual chunk INTO that chunk. Vite's
                    //    preload helper (used by every lazy route) is a dependency of jspdf, so it used to land in
                    //    vendor-jspdf — and every page, the public storefront included, preloaded ~390KB of jspdf
                    //    at startup just to get that helper. Shared runtime helpers are pinned to 'vendor-runtime'.
                    // 2. Match on the exact node_modules package, never a loose substring: '/react/' also matched
                    //    '@sentry/react', pulling Sentry into the vendor-react chunk everyone downloads.
                    // Guarded by `npm run qa:perf` (source rules) and `npm run qa:perf:dist` (built output).
                    manualChunks: function (id) {
                        var normalizedId = id.replace(/\\/g, '/');
                        if (normalizedId.includes('vite/preload-helper') ||
                            normalizedId.includes('vite/modulepreload-polyfill') ||
                            normalizedId.includes('commonjsHelpers') ||
                            normalizedId.includes('/node_modules/@babel/runtime/') ||
                            normalizedId.includes('/node_modules/tslib/')) {
                            return 'vendor-runtime';
                        }
                        if (normalizedId.includes('/src/locales/') ||
                            normalizedId.includes('/src/lib/ui-dictionary.json')) {
                            return 'i18n-locales';
                        }
                        if (normalizedId.includes('/src/shared/components/icons/AppIcons')) {
                            return 'vendor-icons';
                        }
                        var match = normalizedId.match(/\/node_modules\/((?:@[^/]+\/)?[^/]+)\//g);
                        if (!match)
                            return undefined;
                        // Innermost package wins (handles nested node_modules).
                        var pkgName = match[match.length - 1].replace(/^\/node_modules\//, '').replace(/\/$/, '');
                        var chunkByPackage = {
                            jspdf: 'vendor-jspdf',
                            html2canvas: 'vendor-html2canvas',
                            xlsx: 'vendor-xlsx',
                            'pdfjs-dist': 'vendor-pdfjs',
                            recharts: 'vendor-recharts',
                            'lucide-react': 'vendor-icons',
                            react: 'vendor-react',
                            'react-dom': 'vendor-react',
                            scheduler: 'vendor-react',
                            // Shared by react-i18next (startup) AND recharts (lazy): pinned here so it can never drag
                            // vendor-recharts into the startup graph via rule 1 above.
                            'use-sync-external-store': 'vendor-react',
                            'react-is': 'vendor-react',
                            'react-router': 'vendor-router',
                            'react-router-dom': 'vendor-router',
                            '@tanstack/react-query': 'vendor-query',
                            '@tanstack/query-core': 'vendor-query',
                            '@tanstack/react-table': 'vendor-table',
                            '@tanstack/table-core': 'vendor-table',
                            'react-hook-form': 'vendor-forms',
                            '@hookform/resolvers': 'vendor-forms',
                            zod: 'vendor-forms',
                            zustand: 'vendor-state',
                            i18next: 'vendor-i18n',
                            'react-i18next': 'vendor-i18n',
                            'html5-qrcode': 'vendor-qrcode',
                            'browser-image-compression': 'vendor-image-compression',
                        };
                        if (pkgName.startsWith('@sentry/') || pkgName.startsWith('@sentry-internal/'))
                            return 'vendor-sentry';
                        if (pkgName.startsWith('@capacitor/'))
                            return 'vendor-capacitor';
                        return chunkByPackage[pkgName];
                    },
                    chunkFileNames: 'assets/chunks/[name]-[hash].js',
                },
            },
        },
    };
});
