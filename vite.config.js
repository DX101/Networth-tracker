const { defineConfig } = require('vite');
const react = require('@vitejs/plugin-react');
const pkg = require('./package.json');

module.exports = defineConfig({
  root: 'client',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version || '2.5.6')
  },
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3001'
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
});
