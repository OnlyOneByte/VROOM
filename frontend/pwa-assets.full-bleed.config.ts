import { defineConfig, minimal2023Preset } from '@vite-pwa/assets-generator/config';

export default defineConfig({
	headLinkOptions: {
		preset: '2023'
	},
	preset: {
		transparent: { sizes: [], favicons: [] },
		maskable: { ...minimal2023Preset.maskable, padding: 0 },
		apple: { ...minimal2023Preset.apple, padding: 0 }
	},
	images: ['static/app-icon-full-bleed.svg']
});
