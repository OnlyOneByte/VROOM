const { chromium } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');

const [staticDir, out] = process.argv.slice(2);
const exe =
	'/local/home/angryang/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux-arm64/chrome-headless-shell';
const data = (f, type) =>
	`data:${type};base64,${fs.readFileSync(path.join(staticDir, f)).toString('base64')}`;
const fav = data('favicon.svg', 'image/svg+xml');
const ico = data('favicon.ico', 'image/x-icon');
const p512 = data('pwa-512x512.png', 'image/png');
const p192 = data('pwa-192x192.png', 'image/png');
const p64 = data('pwa-64x64.png', 'image/png');
const apple = data('apple-touch-icon-180x180.png', 'image/png');
const mask = data('maskable-icon-512x512.png', 'image/png');
const font = 'font-family:system-ui,sans-serif';
const cap = t => `<figcaption style="${font};font-size:12px;margin-top:6px">${t}</figcaption>`;
const fig = (src, s, t, style = '') =>
	`<figure style="margin:0;text-align:center"><img src="${src}" width="${s}" height="${s}" style="${style}">${cap(t)}</figure>`;
const panel = (bg, fg, inner) =>
	`<div style="background:${bg};color:${fg};padding:20px;display:flex;gap:28px;align-items:flex-end;border-radius:12px">${inner}</div>`;
const h2 = (t, n) =>
	`<h2 style="${font};font-size:22px;margin:24px 0 4px">${t}</h2><p style="${font};font-size:14px;color:#555;margin:0 0 10px">${n}</p>`;
const both = inner =>
	`<div style="display:flex;gap:20px">${panel('#ffffff', '#222', inner)}${panel('#121110', '#eee', inner)}</div>`;

const appRow = both(
	fig(p64, 16, '16px') + fig(p64, 32, '32px') + fig(p192, 180, '180px') + fig(p512, 512, '512px')
);
const favRow = both(
	fig(fav, 16, 'svg 16px') + fig(fav, 32, 'svg 32px') + fig(ico, 48, 'ico 48px')
);

const ring =
	'<div style="position:absolute;inset:10%;border-radius:50%;border:3px dashed #ff3b6b"></div>';
const masked = (r, t) =>
	`<figure style="margin:0;text-align:center"><img src="${mask}" width="128" height="128" style="border-radius:${r}">${cap(t)}</figure>`;
const safe = `<div style="display:flex;gap:28px;align-items:flex-end;background:#fff;padding:20px;border-radius:12px"><figure style="margin:0;text-align:center"><div style="position:relative;width:256px;height:256px"><img src="${mask}" width="256" height="256">${ring}</div>${cap('maskable 512, 80% safe circle')}</figure>${masked('50%', 'circle')}${masked('30%', 'squircle')}${masked('12%', 'rounded square')}${masked('50% 50% 12% 50%', 'teardrop')}</div>`;

const filler = (c, l, fg) =>
	`<div style="width:80px;text-align:center"><div style="width:60px;height:60px;margin:auto;border-radius:22%;background:${c}"></div><div style="${font};font-size:11px;color:${fg};margin-top:4px">${l}</div></div>`;
const tile = (src, r, fg) =>
	`<div style="width:80px;text-align:center"><img src="${src}" width="60" height="60" style="border-radius:${r};box-shadow:0 1px 3px #0005"><div style="${font};font-size:11px;color:${fg};margin-top:4px">VROOM</div></div>`;
const screen = (bg, fg, src, r, t) =>
	`<div><div style="width:360px;padding:32px 14px;border-radius:28px;background:${bg};display:flex;justify-content:space-around">${filler('#3a8d5d', 'Maps', fg)}${filler('#d9534f', 'Music', fg)}${tile(src, r, fg)}${filler('#4a7bd0', 'Mail', fg)}</div><p style="${font};font-size:13px;text-align:center;margin:8px 0 0">${t}</p></div>`;
const wallpapers = [
	['#0b0b0c', '#eee', 'dark'],
	['linear-gradient(160deg,#20314d,#6a3d6e 60%,#c98a5a)', '#fff', 'photo'],
	['linear-gradient(160deg,#f3efe8,#dfe7ef)', '#222', 'light']
];
const homeRow = (src, r, os) =>
	`<div style="display:flex;gap:20px;margin-bottom:16px">${wallpapers
		.map(([bg, fg, n]) => screen(bg, fg, src, r, `${os}, ${n} wallpaper`))
		.join('')}</div>`;

const body = `<h1 style="${font};font-size:28px;margin:0">${process.argv[4] ?? "#968 app icon: Road O (final)"}</h1>${h2('App icon', 'pwa-64 / pwa-192 / pwa-512 PNGs from static/app-icon.svg')}${appRow}${h2('Favicon', 'static/favicon.svg, simplified: ring plus a plain road stroke; favicon.ico 48px from the app icon')}${favRow}${h2('Android maskable', 'maskable-icon-512x512.png (full bleed); the ring sits inside the 80% safe circle')}${safe}${h2('Home screen', 'iOS: apple-touch-icon-180x180.png; Android: maskable under a circle mask')}${homeRow(apple, '22%', 'iOS')}${homeRow(mask, '50%', 'Android')}`;

(async () => {
	const browser = await chromium.launch({ executablePath: exe });
	const page = await browser.newPage({ viewport: { width: 1640, height: 800 } });
	await page.setContent(`<body style="margin:0;padding:28px;background:#f4f2ee">${body}</body>`);
	await page.waitForTimeout(300);
	await page.screenshot({ path: out, fullPage: true });
	await browser.close();
})();
