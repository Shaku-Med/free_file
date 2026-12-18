import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, loadEnv } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

import { config } from "dotenv";
config();
config({ path: ".env.notification" });

export default defineConfig(({mode}) => {
  let isProduction = mode === 'production';
  const serverOnlyModules = [
    'bullmq',
    'ioredis',
    'geoip-lite',
    'web-push',
    'worker_threads',
    'child_process',
    'fs',
    'fs/promises',
    'path',
    'crypto',
    'http',
    'https',
    'net',
    'tls',
    'stream',
    'util',
    'os',
    'dns',
    'assert',
    'url',
    'events',
    'canvas',
    'sharp',
  ];

  let addedModules = isProduction ? {
    build: {
      // Heavy but lazy-loaded feature chunks (player, video card) are expected
      // for a media app; the vendor split below keeps them cacheable.
      chunkSizeWarningLimit: 900,
      rollupOptions: {
        external: (id: string) => {
          if (serverOnlyModules.some(mod => id === mod || id.startsWith(`${mod}/`))) return true;
          if (id.startsWith('node:') || ['fs', 'path', 'crypto', 'stream', 'util', 'events', 'url', 'net', 'tls', 'dns', 'os', 'assert', 'child_process', 'worker_threads'].includes(id)) return true;
          return false;
        },
        output: {
          // Split the big client-only vendors into their own chunks so they
          // cache independently and don't bloat the feature chunks.
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return;
            if (id.includes('hls.js')) return 'vendor-hls';
            if (id.includes('framer-motion')) return 'vendor-motion';
            if (id.includes('swiper')) return 'vendor-swiper';
            if (id.includes('recharts') || id.includes('d3-')) return 'vendor-recharts';
          },
        },
      }
    },
    ssr: {
      noExternal: [],
      external: serverOnlyModules
    },
    optimizeDeps: {
      exclude: serverOnlyModules
    },
    resolve: {
      alias: serverOnlyModules.reduce((acc, mod) => {
        acc[mod] = mod;
        return acc;
      }, {} as Record<string, string>)
    }
  } : {};

  return {
    plugins: [tailwindcss(), reactRouter(), tsconfigPaths()],
    ...addedModules,
    server: {
      port: 3000,
      // Local only. For phone testing on your network run `npm run dev -- --host`;
      // the dev server serves project files, so keep that to trusted networks.
      // 127.0.0.1 rather than localhost, which can bind to ::1 alone on Windows.
      host: '127.0.0.1',
      headers: {
        // 'Cross-Origin-Embedder-Policy': 'require-corp',
        // 'Cross-Origin-Opener-Policy': 'same-origin',
        // disable iframeing 
        // 'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'X-XSS-Protection': '1; mode=block',
      },
      allowedHosts: ['localhost', 'memories.brozy.org'],
    },
  }
});
