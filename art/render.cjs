/* renders the svg art to png at an exact size with Chrome */
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

(async () => {
  const [svgPath, outPath, size, transparent] = process.argv.slice(2);
  const svg = fs.readFileSync(svgPath, 'utf8');
  const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const px = Number(size);
  await page.setViewport({ width: px, height: px, deviceScaleFactor: 1 });
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:${transparent === '1' ? 'transparent' : '#0b1017'}">` +
      `<div style="width:${px}px;height:${px}px">` +
      svg.replace('<svg ', `<svg width="${px}" height="${px}" `) +
      `</div></body></html>`,
    { waitUntil: 'load' },
  );
  await page.screenshot({ path: outPath, omitBackground: transparent === '1' });
  await browser.close();
  console.log(outPath, px);
})();
