require('dotenv').config();
const express = require('express');
const { Client } = require('@notionhq/client');
const axios = require('axios');
const querystring = require('querystring');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const AWS = require('aws-sdk');

const app = express();
app.use(express.json());

// Use OS temp directory for QR codes (works on cloud platforms with ephemeral filesystems)
const qrCodesDir = path.join(os.tmpdir(), 'qr_codes');
if (!fs.existsSync(qrCodesDir)) {
  fs.mkdirSync(qrCodesDir, { recursive: true });
}

// Configure Notion
const notion = new Client({
  auth: process.env.NOTION_API_KEY,
});
const databaseId = process.env.NOTION_DATABASE_ID;

// YOURLS Configuration
const YOURLS_API_URL = 'https://brightestbeginning.me/yourls-api.php';
const YOURLS_API_KEY = process.env.YOURLS_API_KEY;

// Check if we have AWS credentials and bucket name
const awsCredentialsValid = process.env.AWS_ACCESS_KEY_ID && 
                           process.env.AWS_SECRET_ACCESS_KEY && 
                           process.env.AWS_REGION && 
                           process.env.S3_BUCKET_NAME;

// Initialize S3 only if we have valid credentials
const s3 = awsCredentialsValid ? new AWS.S3({
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  region: process.env.AWS_REGION || 'us-east-1'
}) : null;

// Lead Magnet URL mapping
const urlMapping = {
  'milestones': 'https://brightestbeginning.com/12monthmilestones/',
  'sleep': 'https://brightestbeginning.com/nap-guide/',
  'phrases': 'https://brightestbeginning.com/bb_optin/8-common-parenting-phrases-to-rethink/',
  'postpartum': 'https://brightestbeginning.com/bb_optin/optimise-postpartum-recovery/',
  'movements': 'https://brightestbeginning.com/bb_optin/healthy-habits-during-pregnancy/',
  'soothing': 'https://brightestbeginning.com/bb_optin/calm-unsettled-baby-witching-hour/',
  'mealtime': 'https://brightestbeginning.com/bb_optin/mealtime-essentials-guide/',
  'toileting': 'https://brightestbeginning.com/bb_optin/toileting-essentials-guide/',
  'communication': 'https://brightestbeginning.com/communicationmilestoneschart/'
};

// UTM Medium Types and corresponding property names in Notion
const utmMediumConfig = [
  { medium: 'yt_comments', propertyName: 'YT Comments Short URL' },
  { medium: 'yt_description', propertyName: 'YT Description Short URL' },
  { medium: 'qr_code', propertyName: 'YT QR Short URL' }
];

// Helper function to generate QR code
async function generateQRCode(url, videoId) {
  try {
    console.log(`Generating QR code for URL: ${url}`);
    
    const safeVideoId = videoId.toString().replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `qr_${safeVideoId}.png`;
    const filePath = path.join(qrCodesDir, filename);
    
    const options = {
      errorCorrectionLevel: 'H',
      type: 'png',
      quality: 0.92,
      margin: 1,
      color: {
        dark: '#000000',
        light: '#FFFFFF'
      },
      width: 500
    };
    
    await QRCode.toFile(filePath, url, options);
    console.log(`QR code saved to: ${filePath}`);
    
    return filePath;
  } catch (error) {
    console.error('Error generating QR code:', error.message);
    throw error;
  }
}

// Helper function to upload QR code to S3
async function uploadQRCodeToS3(filePath, videoId) {
  try {
    if (!s3 || !process.env.S3_BUCKET_NAME) {
      console.error('S3 is not properly configured. Check AWS credentials and bucket name.');
      return null;
    }
    
    console.log(`Uploading QR code to S3: ${filePath}`);
    
    const fileContent = fs.readFileSync(filePath);
    const safeVideoId = videoId.toString().replace(/[^a-zA-Z0-9]/g, '_');
    const fileName = `qr_${safeVideoId}.png`;
    
    const params = {
      Bucket: process.env.S3_BUCKET_NAME,
      Key: `qr-codes/${fileName}`,
      Body: fileContent,
      ContentType: 'image/png'
    };
    
    const uploadResult = await s3.upload(params).promise();
    console.log(`File uploaded successfully to S3 at ${uploadResult.Location}`);

    // Clean up local file after successful upload
    try {
      fs.unlinkSync(filePath);
      console.log(`Cleaned up local file: ${filePath}`);
    } catch (cleanupError) {
      console.warn(`Could not clean up local file: ${cleanupError.message}`);
    }

    return uploadResult.Location;
  } catch (error) {
    console.error('Error uploading to S3:', error);
    return null;
  }
}

// Helper function to shorten URL
async function shortenUrl(longUrl) {
  try {
    console.log(`Attempting to shorten URL: ${longUrl}`);
    
    const params = {
      signature: YOURLS_API_KEY,
      action: 'shorturl',
      url: longUrl,
      format: 'json'
    };
    
    const response = await axios.get(YOURLS_API_URL, { params });
    
    if (response.data && response.data.shorturl) {
      console.log(`Successfully shortened to: ${response.data.shorturl}`);
      return response.data.shorturl;
    } else if (response.data && response.data.status && response.data.status === 'error') {
      if (response.data.code === 'error:url' && response.data.message.includes('already exists')) {
        console.log('URL already exists in YOURLS');
        if (response.data.shorturl) {
          return response.data.shorturl;
        } else {
          return await getExistingShortUrl(longUrl);
        }
      } else {
        throw new Error(`YOURLS error: ${response.data.message}`);
      }
    }
    
    throw new Error('Failed to get shortened URL from YOURLS response');
  } catch (error) {
    if (error.response && error.response.status === 400) {
      console.log('Received 400 error - URL may already exist in YOURLS');
      if (error.response.data && error.response.data.shorturl) {
        return error.response.data.shorturl;
      }
      return await getExistingShortUrl(longUrl);
    }
    throw error;
  }
}

// Helper function to get existing short URL
async function getExistingShortUrl(longUrl) {
  try {
    const params = {
      signature: YOURLS_API_KEY,
      action: 'url-stats',
      url: longUrl,
      format: 'json'
    };
    
    const response = await axios.get(YOURLS_API_URL, { params });
    
    if (response.data && response.data.shorturl) {
      return response.data.shorturl;
    }
    
    throw new Error('Could not find existing short URL');
  } catch (error) {
    console.error('Error looking up existing short URL:', error.message);
    throw error;
  }
}

// Process a single page
async function processPage(page) {
  try {
    console.log('Processing page:', page.id);
    
    const properties = page.properties;
    
    // Extract YouTube Video ID
    let videoId = null;
    if (properties['Video No.'] && properties['Video No.'].type === 'number') {
      videoId = properties['Video No.'].number;
      if (videoId !== null) {
        videoId = videoId.toString();
      }
    }
    
    // Extract Lead Magnet
    let leadMagnet = null;
    if (properties['Lead Magnet'] && properties['Lead Magnet'].type === 'select') {
      if (properties['Lead Magnet'].select) {
        leadMagnet = properties['Lead Magnet'].select.name;
      }
    }
    
    console.log(`Video ID: ${videoId}, Lead Magnet: ${leadMagnet}`);
    
    if (!videoId || !leadMagnet) {
      console.log('Skipping page - missing required fields:', page.id);
      return { success: false, error: 'Missing required fields' };
    }
    
    // Check if any of the short URL fields need to be updated
    const urlsToUpdate = [];
    let needsUpdate = false;
    
    for (const config of utmMediumConfig) {
      if (!properties[config.propertyName] || 
          properties[config.propertyName].type !== 'url' || 
          !properties[config.propertyName].url) {
        urlsToUpdate.push(config);
        needsUpdate = true;
      }
    }
    
    const missingQRCode = !properties['QR Code'] || 
                        properties['QR Code'].type !== 'url' || 
                        !properties['QR Code'].url;
                        
    const hasQRShortUrl = properties['YT QR Short URL'] && 
                        properties['YT QR Short URL'].type === 'url' && 
                        properties['YT QR Short URL'].url;
    
    const needsQRCodeOnly = missingQRCode && hasQRShortUrl;
    
    if (!needsUpdate && !needsQRCodeOnly) {
      console.log('Skipping page - all URLs and QR code already exist:', page.id);
      return { success: true, message: 'All URLs and QR code already exist' };
    }
    
    // Get base URL for the lead magnet
    const leadMagnetLower = leadMagnet.toLowerCase();
    const targetUrl = urlMapping[leadMagnetLower];
    
    if (!targetUrl) {
      console.error(`Unknown lead magnet type: ${leadMagnet}`);
      return { success: false, error: `Unknown lead magnet type: ${leadMagnet}` };
    }
    
    // Generate and shorten URLs
    const propertiesToUpdate = {};
    let qrCodeShortUrl = null;
    
    if (needsUpdate) {
      for (const config of urlsToUpdate) {
        const longUrl = `${targetUrl}?lead_source=youtube_${videoId}&utm_medium=${config.medium}`;
        try {
          const shortUrl = await shortenUrl(longUrl);
          propertiesToUpdate[config.propertyName] = { url: shortUrl };
          
          if (config.medium === 'qr_code') {
            qrCodeShortUrl = shortUrl;
          }
        } catch (error) {
          console.error(`Error shortening URL for ${config.medium}:`, error.message);
        }
      }
    }
    
    if (needsQRCodeOnly && !qrCodeShortUrl && hasQRShortUrl) {
      qrCodeShortUrl = properties['YT QR Short URL'].url;
    }
    
    // Generate and upload QR code
    if (qrCodeShortUrl) {
      try {
        const qrCodePath = await generateQRCode(qrCodeShortUrl, videoId);
        
        if (awsCredentialsValid) {
          const qrCodeUrl = await uploadQRCodeToS3(qrCodePath, videoId);
          if (qrCodeUrl) {
            propertiesToUpdate['QR Code'] = { url: qrCodeUrl };
          }
        }
      } catch (error) {
        console.error('Error with QR code:', error.message);
      }
    }
    
    // Update Notion page
    if (Object.keys(propertiesToUpdate).length > 0) {
      await notion.pages.update({
        page_id: page.id,
        properties: propertiesToUpdate
      });
      return { success: true, updated: Object.keys(propertiesToUpdate) };
    }
    
    return { success: true, message: 'No updates needed' };
  } catch (error) {
    console.error('Error processing page:', error);
    return { success: false, error: error.message };
  }
}

// Main processing function - always processes new records only
async function processNewRecords() {
  try {
    let allPages = [];
    let hasMore = true;
    let startCursor = undefined;
    
    console.log('Starting to process new records...');
    
    // Fetch all pages with pagination
    while (hasMore) {
      const response = await notion.databases.query({
        database_id: databaseId,
        start_cursor: startCursor,
        page_size: 100
      });
      
      allPages = allPages.concat(response.results);
      hasMore = response.has_more;
      startCursor = response.next_cursor;
    }
    
    console.log(`Total pages fetched: ${allPages.length}`);
    
    // Filter for pages that need processing
    const pagesToProcess = allPages.filter(page => {
      const props = page.properties;
      
      const hasVideoId = props['Video No.'] && 
                       props['Video No.'].type === 'number' && 
                       props['Video No.'].number !== null;
      
      const hasLeadMagnet = props['Lead Magnet'] && 
                          props['Lead Magnet'].type === 'select' && 
                          props['Lead Magnet'].select !== null;
      
      let missingUrls = false;
      for (const config of utmMediumConfig) {
        if (!props[config.propertyName] || 
            props[config.propertyName].type !== 'url' || 
            !props[config.propertyName].url) {
          missingUrls = true;
          break;
        }
      }
      
      const missingQRCode = !props['QR Code'] || 
                          props['QR Code'].type !== 'url' || 
                          !props['QR Code'].url;
      
      const hasQRShortUrl = props['YT QR Short URL'] && 
                          props['YT QR Short URL'].type === 'url' && 
                          props['YT QR Short URL'].url;
      
      return (hasVideoId && hasLeadMagnet && missingUrls) || 
             (hasVideoId && hasLeadMagnet && !missingUrls && missingQRCode && hasQRShortUrl);
    });
    
    console.log(`Found ${pagesToProcess.length} pages that need processing`);
    
    // Process all pages that need it
    const results = [];
    for (let i = 0; i < pagesToProcess.length; i++) {
      const page = pagesToProcess[i];
      console.log(`Processing ${i + 1} of ${pagesToProcess.length}...`);
      
      const result = await processPage(page);
      results.push({
        pageId: page.id,
        ...result
      });
      
      // Add delay to avoid rate limiting
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    
    const successCount = results.filter(r => r.success).length;
    const failedCount = results.filter(r => !r.success).length;
    
    return {
      totalPages: allPages.length,
      needingProcessing: pagesToProcess.length,
      processed: results.length,
      successful: successCount,
      failed: failedCount,
      timestamp: new Date().toISOString(),
      results: results
    };
  } catch (error) {
    console.error('Error processing pages:', error);
    throw error;
  }
}

// Simple webhook endpoint - just one button needed
app.post('/webhook/process', async (req, res) => {
  try {
    // Check for secret in header first, then body (for backward compatibility)
    const secret = req.headers['x-webhook-secret'] || req.headers['webhook-secret'] || req.body.secret;
    
    // Simple secret validation (optional but recommended)
    if (process.env.WEBHOOK_SECRET && secret !== process.env.WEBHOOK_SECRET) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    
    console.log('Webhook triggered - Processing new records...');
    
    // Process all new records
    const result = await processNewRecords();
    
    console.log(`Processing complete. Processed ${result.successful} records successfully.`);
    
    res.json({
      success: true,
      summary: `Processed ${result.successful} of ${result.needingProcessing} records that needed updates`,
      ...result
    });
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    environment: {
      notionConfigured: !!process.env.NOTION_API_KEY,
      yourlsConfigured: !!process.env.YOURLS_API_KEY,
      awsConfigured: awsCredentialsValid
    }
  });
});

// Status endpoint to check last run
app.get('/status', async (req, res) => {
  try {
    // Get a quick count of records needing processing
    let needsProcessing = 0;
    let totalRecords = 0;
    let hasMore = true;
    let startCursor = undefined;
    
    while (hasMore) {
      const response = await notion.databases.query({
        database_id: databaseId,
        start_cursor: startCursor,
        page_size: 100
      });
      
      totalRecords += response.results.length;
      
      // Count records needing processing
      response.results.forEach(page => {
        const props = page.properties;
        
        const hasVideoId = props['Video No.'] && 
                         props['Video No.'].type === 'number' && 
                         props['Video No.'].number !== null;
        
        const hasLeadMagnet = props['Lead Magnet'] && 
                            props['Lead Magnet'].type === 'select' && 
                            props['Lead Magnet'].select !== null;
        
        if (hasVideoId && hasLeadMagnet) {
          let missingUrls = false;
          for (const config of utmMediumConfig) {
            if (!props[config.propertyName] || 
                props[config.propertyName].type !== 'url' || 
                !props[config.propertyName].url) {
              missingUrls = true;
              break;
            }
          }
          
          const missingQRCode = !props['QR Code'] || 
                              props['QR Code'].type !== 'url' || 
                              !props['QR Code'].url;
          
          const hasQRShortUrl = props['YT QR Short URL'] && 
                              props['YT QR Short URL'].type === 'url' && 
                              props['YT QR Short URL'].url;
          
          if (missingUrls || (missingQRCode && hasQRShortUrl)) {
            needsProcessing++;
          }
        }
      });
      
      hasMore = response.has_more;
      startCursor = response.next_cursor;
    }
    
    res.json({
      status: 'ready',
      totalRecords: totalRecords,
      needsProcessing: needsProcessing,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      status: 'error',
      error: error.message
    });
  }
});

// Start server
const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0'; // Bind to all interfaces for cloud deployment

app.listen(PORT, HOST, () => {
  console.log(`Server running on ${HOST}:${PORT}`);
  console.log(`Webhook endpoint: POST /webhook/process`);
  console.log(`Health check: GET /health`);
  console.log(`Status check: GET /status`);
  console.log('\nThis service will process all new records when triggered.');
});