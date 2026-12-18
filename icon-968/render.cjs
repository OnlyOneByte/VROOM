const { chromium } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const dir = __dirname;
const out = process.argv[2];
const exe =
	'/local/home/angryang/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux-arm64/chrome-headless-shell';
const icons = [
	['1-dial.svg', 'Dial O', 'gauge ring, ticks, short needle'],
	['2-tyre.svg', 'Tyre O', 'tread around the ring, hub in the centre'],
	['3-road.svg', 'Road O', 'road with dashed centre line curving through'],
	['4-monogram.svg', 'Monogram', 'bold V inside the O, soft gradient tile']
].map(([f, name, note]) => ({
	name,
	note,
	src: 'data:image/svg+xml;base64,' + fs.readFileSync(path.join(dir, f)).toString('base64')
}));
const sizes = [16, 32, 180, 512];
const font = 'font-family:system-ui,sans-serif';

const group = (src, bg, fg) =>
	`<div style="background:${bg};color:${fg};padding:20px;display:flex;gap:28px;align-items:flex-end;border-radius:12px">${sizes
		.map(
			s =>
				`<figure style="margin:0;text-align:center"><img src="${src}" width="${s}" height="${s}"><figcaption style="${font};font-size:12px;margin-top:6px">${s}px</figcaption></figure>`
		)
		.join('')}</div>`;

const rows = icons
	.map(
		(ic, i) =>
			`<section style="margin-bottom:28px"><h2 style="${font};font-size:22px;margin:0 0 4px">${i + 1}. ${ic.name}</h2><p style="${font};font-size:14px;color:#555;margin:0 0 10px">${ic.note}</p><div style="display:flex;gap:20px">${group(ic.src, '#ffffff', '#222')}${group(ic.src, '#121110', '#eee')}</div></section>`
	)
	.join('');

const app = (src, label, color) =>
	`<div style="width:84px;text-align:center"><img src="${src}" width="64" height="64" style="filter:drop-shadow(0 1px 2px #0005)"><div style="${font};font-size:11px;color:${color};margin-top:4px">${label}</div></div>`;
const screen = (bg, color, title) =>
	`<div><div style="width:420px;padding:36px 18px;border-radius:30px;background:${bg};display:flex;justify-content:space-around">${icons
		.map((ic, i) => app(ic.src, `${i + 1}. ${ic.name}`, color))
		.join('')}</div><p style="${font};font-size:13px;text-align:center;margin:8px 0 0">${title}</p></div>`;

const home = `<section><h2 style="${font};font-size:22px;margin:0 0 10px">Home screen</h2><div style="display:flex;gap:20px">${screen('#0b0b0c', '#eee', 'Dark wallpaper')}${screen('linear-gradient(160deg,#20314d,#4a2a44)', '#fff', 'Dark photo wallpaper')}${screen('linear-gradient(160deg,#f3efe8,#dfe7ef)', '#222', 'Light wallpaper')}</div></section>`;

(async () => {
	const browser = await chromium.launch({ executablePath: exe });
	const page = await browser.newPage({ viewport: { width: 1900, height: 800 } });
	await page.setContent(
		`<body style="margin:0;padding:28px;background:#f4f2ee"><h1 style="${font};font-size:28px;margin:0 0 20px">#968 app icon directions</h1>${rows}${home}</body>`
	);
	await page.waitForTimeout(300);
	await page.screenshot({ path: out, fullPage: true });
	await browser.close();
})();
