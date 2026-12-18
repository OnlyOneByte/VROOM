import adapter from '@sveltejs/adapter-node';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { withPwa } from '@vite-pwa/sveltekit';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vitest/config';
import { defaultClientConditions } from 'vite';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { messageKeysPlugin } from './scripts/i18n-keys.mjs';

const apiProxy = {
	'/api': {
		target: 'http://localhost:3001',
		changeOrigin: true
	}
};

export default defineConfig({
	plugins: [
		messageKeysPlugin(),
		paraglideVitePlugin({
			project: './project.inlang',
			outdir: './src/lib/paraglide',
			strategy: ['cookie', 'preferredLanguage', 'baseLocale'],
			emitTsDeclarations: true
		}),
		tailwindcss(),
		withPwa(
			{
				preprocess: vitePreprocess(),
				adapter: adapter(),
				serviceWorker: { register: false },
				csp: {
					mode: 'auto',
					directives: {
						'script-src': ['self'],
						'object-src': ['none'],
						'base-uri': ['self'],
						'frame-ancestors': ['none']
					}
				}
			},
			{
				strategies: 'buildSW',
				filename: 'service-worker.js',
				registerType: 'autoUpdate',
				buildBase: '/',
				scope: '/',
				buildSW: {
					swSrc: 'src/service-worker/index.ts',
					globPatterns: ['client/**/*.{js,css,ico,png,svg,webp,webmanifest,woff2}'],
					globIgnores: ['client/screenshots/**'],
					// withPwa appends a prerendered/ pattern that this app never matches; strict globbing would fail the build.
					globStrict: false
				},
				manifest: {
					name: 'VROOM Car Tracker',
					short_name: 'VROOM',
					id: '/',
					description: 'Track your vehicle expenses and analyze costs with VROOM Car Tracker',
					start_url: '/',
					scope: '/',
					display: 'standalone',
					background_color: '#ffffff',
					theme_color: '#1f2937',
					orientation: 'portrait-primary',
					icons: [
						{ src: '/pwa-64x64.png', sizes: '64x64', type: 'image/png' },
						{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
						{ src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
						{
							src: '/maskable-icon-512x512.png',
							sizes: '512x512',
							type: 'image/png',
							purpose: 'maskable'
						}
					],
					screenshots: [
						{
							src: '/screenshots/dashboard-narrow.png',
							sizes: '1080x1920',
							type: 'image/png',
							form_factor: 'narrow',
							label: 'What you spent in the last 30 days, by category and by car'
						},
						{
							src: '/screenshots/dashboard-wide.png',
							sizes: '1920x1080',
							type: 'image/png',
							form_factor: 'wide',
							label: 'Your spending at a glance, with running cost by month'
						}
					]
				}
			}
		)
	],
	test: {
		include: ['src/**/*.{test,spec}.{js,ts}'],
		environment: 'happy-dom',
		setupFiles: ['src/test-setup.ts'],
		globals: true,
		server: {
			deps: {
				inline: ['svelte', '@testing-library/svelte', '@testing-library/svelte-core']
			}
		},
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json-summary'],
			reportsDirectory: './coverage',
			include: ['src/**/*.{ts,svelte}'],
			exclude: [
				'src/**/__tests__/**',
				'src/**/*.{test,spec}.ts',
				'src/**/*.d.ts',
				'src/test-setup.ts',
				'src/test-env-mock.ts',
				'src/test-utils/**',
				'src/lib/components/ui/**'
			],
			thresholds: {
				lines: 76,
				statements: 74,
				functions: 74,
				branches: 70
			}
		},
		alias: {
			'$app/env/public': new URL('./src/test-env-mock.ts', import.meta.url).pathname
		}
	},
	// Vitest's default conditions omit 'browser'; without it inlined svelte loads its server entry, where mount() throws.
	resolve: {
		conditions: [...defaultClientConditions],
		// shortcut: LayerChart calls d3-geo only when a chart has a map projection, which VROOM never sets, and takes one colour list from d3-scale-chromatic, so these stand-ins keep about 15 KB off the charts; drop an alias before using geo charts or another scheme.
		alias: {
			'd3-geo': new URL('./src/lib/vendor/d3-geo.ts', import.meta.url).pathname,
			'd3-scale-chromatic': new URL('./src/lib/vendor/d3-scale-chromatic.ts', import.meta.url)
				.pathname
		}
	},
	optimizeDeps: {
		include: [
			'embla-carousel-svelte',
			'@lucide/svelte/icons/arrow-left',
			'@lucide/svelte/icons/arrow-right'
		]
	},
	server: {
		proxy: apiProxy
	},
	preview: {
		port: 4173,
		// Without strictPort a busy port silently shifts, leaving callers waiting on the pinned one.
		strictPort: true,
		proxy: apiProxy
	}
});
