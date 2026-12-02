import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const keyPath = path.join(rootDir, 'certs', 'lan-key.pem');
const certPath = path.join(rootDir, 'certs', 'lan-cert.pem');
const https = fs.existsSync(keyPath) && fs.existsSync(certPath)
  ? {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    }
  : undefined;

export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 5173,
    https,
    // Tunnel / LAN hostnames (trycloudflare etc.) are how phones reach this.
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 4174,
    strictPort: true,
    https,
    allowedHosts: true,
  },
  build: {
    target: 'safari16',
    chunkSizeWarningLimit: 2000,
  },
});
