import express from 'express';
import cors from 'cors';
import axios from 'axios';
import * as cheerio from 'cheerio';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(__dirname, 'scraper_logs.jsonl');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const validateUrl = (url) => {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch (err) {
    return false;
  }
};

const logScrapeResult = (url, success, data, method, error = null) => {
  const logEntry = {
    timestamp: new Date().toISOString(),
    url,
    success,
    data,
    method, 
    error: error ? error.message : null
  };
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(logEntry) + '\n');
  } catch (e) {
    console.error('Failed to write to log file:', e.message);
  }
};

app.post('/scrape', async (req, res) => {
  const { url } = req.body;

  if (!url || !validateUrl(url)) {
    return res.status(400).json({ 
        success: false, 
        error: 'Invalid URL provided. Please ensure it starts with http:// or https://' 
    });
  }

  console.log(`Processing scrape request for: ${url}`);

  try {
    const { data } = await axios.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'max-age=0',
        'Sec-Ch-Ua': '"Not A(Brand";v="99", "Google Chrome";v="121", "Chromium";v="121"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
        'Connection': 'keep-alive'
      },
      timeout: 10000
    });

    const $ = cheerio.load(data);

    // Extract Title
    const title = $('meta[property="og:title"]').attr('content') || 
                  $('title').text().trim();

    // Extract Image
    const image = $('meta[property="og:image"]').attr('content') || 
                  $('meta[name="twitter:image"]').attr('content') ||
                  $('link[rel="image_src"]').attr('href') ||
                  $('#landingImage').attr('src') || // Amazon
                  $('#imgBlkFront').attr('src') || // Amazon Books
                  $('#main-image').attr('src') || // Common id
                  $('.product-image-photo').attr('src') || // Common class
                  null;

    // Extract Price
    let price = null;
    let priceMethod = 'none';

    // 1. Try Specific Selectors (Amazon, Flipkart, etc.)
    const priceSelectors = [
      '.a-price .a-offscreen',                // Amazon
      '#priceblock_ourprice',                 // Amazon (Legacy)
      '#priceblock_dealprice',                // Amazon (Legacy)
      '.a-text-price .a-offscreen',           // Amazon (Backup)
      'div[class*="_30jeq3"]',                // Flipkart (Common class)
      'div[class*="Nx9bqj"]',                 // Flipkart (Newer class)
      '.pdp-price strong',                    // Myntra
      '.pdp-price',                           // Myntra
      '.price',                               // Generic
      '.product-price',                       // Generic
      '[itemprop="price"]'                    // Microdata
    ];

    for (const selector of priceSelectors) {
      const element = $(selector).first();
      if (element.length) {
        price = element.text().trim();
        if (price) {
            priceMethod = `selector: ${selector}`;
            break;
        }
      }
    }

    // 2. Try JSON-LD (Structured Data) - Good for Myntra & others
    if (!price) {
      try {
        const scripts = $('script[type="application/ld+json"]');
        scripts.each((i, el) => {
           if (price) return;
           try {
             const jsonData = JSON.parse($(el).html());
             // Look for Product schema
             const products = Array.isArray(jsonData) ? jsonData : [jsonData];
             const product = products.find(item => item['@type'] === 'Product');
             
             if (product && product.offers) {
                const offer = Array.isArray(product.offers) ? product.offers[0] : product.offers;
                if (offer && (offer.price || offer.highPrice)) { // highPrice often listing price
                    // Myntra uses 'price' in offers
                    const extracted = offer.price || offer.highPrice;
                    const currency = offer.priceCurrency || '₹'; // Default to INR if missing on Indian sites
                    price = `${currency} ${extracted}`.trim();
                    priceMethod = 'json-ld';
                }
             }
           } catch (e) { /* ignore json parse err */ }
        });
      } catch (e) { /* ignore cheerio err */ }
    }

    // 3. Try Generic Meta Tags
    if (!price) {
      const metaPrice = $('meta[property="product:price:amount"]').attr('content') ||
                        $('meta[property="og:price:amount"]').attr('content');
      const metaCurrency = $('meta[property="product:price:currency"]').attr('content') ||
                           $('meta[property="og:price:currency"]').attr('content');
      
      if (metaPrice) {
        price = `${metaCurrency || ''} ${metaPrice}`.trim();
        priceMethod = 'meta-tags';
      }
    }

    // 4. Last Resort: Regex on Body Text (Naive)
    if (!price) {
      const bodyText = $('body').text();
      const priceRegex = /([$₹€£] ?\d+([\.,]\d{1,2})?)|(\d+([\.,]\d{1,2})? ?(USD|INR|EUR|GBP))/i;
      const possiblePrice = priceRegex.exec(bodyText);
      if (possiblePrice) {
          price = possiblePrice[0].trim();
          priceMethod = 'regex-body';
      }
    }

    // Final Fallback for missing data
    if (!price) price = 'Price not specified';
    if (!title) price = 'Title not found';
    if (!image) image = 'Image not found'; // Or a default placeholder URL

    const resultData = {
        product_title: title,
        product_image: image,
        product_price: price,
        product_url: url,
        scraped_at: new Date().toISOString()
    };

    logScrapeResult(url, true, resultData, priceMethod);

    res.json({
        success: true,
        data: resultData
    });

  } catch (error) {
    const errorMsg = error.response ? `Status Code ${error.response.status}` : error.message;
    logScrapeResult(url, false, null, 'failed', error);
    
    // Return fallback response as requested for graceful handling
    res.json({
        success: false,
        error: errorMsg,
        data: {
             product_title: 'Title not found',
             product_image: 'Image not found',
             product_price: 'Price not specified',
             product_url: url
        }
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
