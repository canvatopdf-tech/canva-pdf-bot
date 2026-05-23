const express = require('express');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const app = express();
app.use(express.json());

let activeJobs = 0;
const MAX_CONCURRENT = 3;
const jobQueue = [];

// ======= בדיקת חיים =======
app.get('/health', (req, res) => {
  res.json({ status: 'ok', activeJobs, queue: jobQueue.length });
});

// ======= הורדת PDF =======
app.post('/download-pdf', async (req, res) => {
  let { canvaUrl } = req.body;

  if (!canvaUrl) {
    return res.status(400).json({ error: 'לא התקבל קישור' });
  }

  // תמיכה בקישורים מקוצרים canva.link
  if (canvaUrl.includes('canva.link')) {
    try {
      canvaUrl = await resolveRedirect(canvaUrl);
      console.log('קישור מקוצר נפתח ל:', canvaUrl);
    } catch (e) {
      return res.status(400).json({ error: 'לא הצלחנו לפתוח את הקישור המקוצר' });
    }
  }

  if (!canvaUrl.includes('canva.com')) {
    return res.status(400).json({ error: 'קישור לא תקין - חייב להיות של Canva' });
  }

  if (jobQueue.length >= 10) {
    return res.status(503).json({ error: 'השרת עמוס, נסה שוב בעוד דקה' });
  }

  return new Promise((resolve) => {
    jobQueue.push({ canvaUrl, res, resolve });
    processQueue();
  });
});

// ======= תור עבודה =======
async function processQueue() {
  if (activeJobs >= MAX_CONCURRENT || jobQueue.length === 0) return;
  const job = jobQueue.shift();
  activeJobs++;

  try {
    const result = await downloadPdf(job.canvaUrl);
    job.res.json(result);
  } catch (error) {
    job.res.status(500).json({ error: error.message });
  } finally {
    activeJobs--;
    job.resolve();
    processQueue();
  }
}

// ======= פתיחת קישור מקוצר =======
function resolveRedirect(url) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    const req = protocol.request(url, { method: 'HEAD' }, (res) => {
      if (res.headers.location) {
        resolve(res.headers.location);
      } else {
        reject(new Error('לא נמצא redirect'));
      }
    });
    req.on('error', reject);
    req.setTimeout(5000, () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

// ======= הורדת PDF עם Puppeteer מהיר =======
async function downloadPdf(canvaUrl) {
  const DOWNLOAD_PATH = '/tmp/canva-' + Date.now();
  fs.mkdirSync(DOWNLOAD_PATH, { recursive: true });

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--single-process',
        '--no-zygote',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-sync',
        '--disable-translate',
        '--hide-scrollbars',
        '--metrics-recording-only',
        '--mute-audio',
        '--no-first-run',
        '--safebrowsing-disable-auto-update'
      ]
    });

    const page = await browser.newPage();

    // חוסם כל מה שלא נחוץ - מהיר יותר משמעותית
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const type = req.resourceType();
      const url = req.url();
      // חוסם: פונטים, מדיה, analytics, פרסומות
      if (
        ['font', 'media', 'websocket'].includes(type) ||
        url.includes('analytics') ||
        url.includes('tracking') ||
        url.includes('ads') ||
        url.includes('intercom') ||
        url.includes('hotjar')
      ) {
        req.abort();
      } else {
        req.continue();
      }
    });

    // הגדרת הורדות
    const client = await page.createCDPSession();
    await client.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: DOWNLOAD_PATH
    });

    console.log('טוען דף:', canvaUrl);
    await page.goto(canvaUrl, {
      waitUntil: 'domcontentloaded', // מהיר יותר מ-networkidle2
      timeout: 25000
    });

    // המתנה קצרה יותר - 2 שניות במקום 4
    await sleep(2000);

    // לוחץ Download
    const downloadClicked = await tryClick(page, [
      '[data-testid="download-button"]',
      'button[aria-label*="Download"]',
      'button[aria-label*="הורד"]',
      '[class*="downloadButton"]',
      'button[title*="Download"]',
      '[data-focusable-id*="download"]'
    ]);

    if (!downloadClicked) {
      throw new Error('לא נמצא כפתור הורדה - ודא שהקישור ציבורי');
    }

    await sleep(1500); // קצר יותר

    // בוחר PDF
    await tryClick(page, [
      '[data-testid="pdf-option"]',
      '[aria-label*="PDF"]',
      '[data-value*="pdf"]',
      'li[class*="pdf"]',
      'button[class*="pdf"]'
    ]);

    await sleep(1000);

    // לוחץ Download הסופי
    await tryClick(page, [
      '[data-testid="export-button"]',
      'button[aria-label*="Download PDF"]',
      '[class*="exportButton"]',
      'button[class*="primary"]'
    ]);

    // מחכה לקובץ - עד 25 שניות
    console.log('ממתין לקובץ...');
    const pdfPath = await waitForFile(DOWNLOAD_PATH, 25000);
    if (!pdfPath) throw new Error('הקובץ לא הורד - נסה שוב');

    const pdfBuffer = fs.readFileSync(pdfPath);
    console.log('הצלחה! גודל:', Math.round(pdfBuffer.length / 1024), 'KB');

    return {
      success: true,
      pdf: pdfBuffer.toString('base64'),
      filename: path.basename(pdfPath)
    };

  } finally {
    if (browser) await browser.close();
    try { fs.rmSync(DOWNLOAD_PATH, { recursive: true }); } catch(e) {}
  }
}

// ======= פונקציות עזר =======
async function tryClick(page, selectors) {
  for (const sel of selectors) {
    try {
      await page.waitForSelector(sel, { timeout: 2500 });
      await page.click(sel);
      return true;
    } catch (e) { continue; }
  }
  return false;
}

function waitForFile(dir, timeout) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      try {
        const files = fs.readdirSync(dir);
        const pdf = files.find(f => f.endsWith('.pdf') && !f.includes('.crdownload'));
        if (pdf) { clearInterval(iv); resolve(path.join(dir, pdf)); }
        else if (Date.now() - start > timeout) { clearInterval(iv); resolve(null); }
      } catch(e) { clearInterval(iv); resolve(null); }
    }, 800);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ======= הפעלה =======
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('✅ שרת פועל על פורט ' + PORT));
