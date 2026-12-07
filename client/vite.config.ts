import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // In dev, forward API calls to the local server so no VITE_API_URL is needed
    proxy: { '/api': process.env.VITE_DEV_API_TARGET || 'http://localhost:3001' },
  },
})
