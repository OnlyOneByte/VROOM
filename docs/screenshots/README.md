# README screenshots

The images in the top-level README come from the demo garage, the read-only sample data a server offers when `DEMO_MODE` is on. Each image has a light version (`<name>.png`, or `.gif`) and a dark version (`<name>-dark.png` or `-dark.gif`). The README picks between them with `<picture>`, so GitHub shows the one that matches the reader's theme.

| File | What it shows | Size |
|---|---|---|
| `dashboard.png` | Home dashboard | 1280×900 |
| `dashboard-mobile.png` | Home dashboard on a phone | 375×812 |
| `vehicle-finance.png` | The Finance tab for the Daily Driver, which has the loan | 1280×900 |
| `analytics.png` | Explore, the first tab of Analytics | 1280×1050 |
| `add-expense.gif` | Filling in a new expense. Saving is off in the demo, so the GIF stops before saving | 1280×760 |

## Retake them

`frontend/screenshots/readme.spec.ts` captures every image in both color schemes, using the same demo-garage setup as the accessibility suite.

1. Build the frontend: `cd frontend && npm run build`.
2. Start the backend with the demo garage on, and the built frontend next to it:

   ```sh
   cd backend
   DATABASE_URL=./data/shots.db PORT=3001 HOST=127.0.0.1 DEMO_MODE=true \
     FRONTEND_URL=http://127.0.0.1:4173 CORS_ORIGINS=http://127.0.0.1:4173 \
     DISABLE_RATE_LIMIT=true bun src/index.ts
   ```

   In another shell:

   ```sh
   cd frontend
   PORT=4173 HOST=127.0.0.1 PUBLIC_API_URL=http://127.0.0.1:3001 node build
   ```

3. Capture: `cd frontend && npx playwright test -c screenshots/playwright.config.ts`.
   - The PNGs are written straight into this folder.
   - The GIF frames go to `frames/` here. Don't commit them.
   - Variables:
     - `SHOTS_BASE_URL` and `SHOTS_API_URL` change the two addresses.
     - `SHOTS_OUT` writes the images somewhere else.
     - `SHOTS_CHROMIUM` points to a different Chromium binary.
4. Turn each set of GIF frames into a GIF, one frame every 0.6 seconds, with any encoder. For example, with ffmpeg:

   ```sh
   ffmpeg -framerate 5/3 -i frames/add-expense-%02d.png -vf "split[a][b];[a]palettegen[p];[b][p]paletteuse" add-expense.gif
   ffmpeg -framerate 5/3 -i frames/add-expense-dark-%02d.png -vf "split[a][b];[a]palettegen[p];[b][p]paletteuse" add-expense-dark.gif
   ```

5. Look at every image before you commit it.
   - If the UI changed what an image shows, update its alt text in the README.
   - The demo banner is hidden in the captures, because every page shows it.
