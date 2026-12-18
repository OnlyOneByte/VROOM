import { defineConfig, minimal2023Preset } from '@vite-pwa/assets-generator/config';

export default defineConfig({
	headLinkOptions: {
		preset: '2023'
	},
	preset: {
		...minimal2023Preset,
		maskable: {
			...minimal2023Preset.maskable,
			padding: 0.15,
			resizeOptions: { background: '#1d1a17' }
		},
		apple: { ...minimal2023Preset.apple, padding: 0.15, resizeOptions: { background: '#1d1a17' } },
		favicon: {
			sizes: [48],
			resizeOptions: { background: 'transparent' }
		}
	},
	images: ['static/favicon.svg']
});
