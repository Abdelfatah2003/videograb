const express = require('express');
const cors = require('cors');
const { spawn, exec } = require('child_process');
const { promisify } = require('util');
const stream = require('stream'); // ← مطلوب لتحويل Web Stream إلى Node Stream

const execAsync = promisify(exec);

const app = express();
const PORT = process.env.PORT || 5000;

// ✅ Middleware يجب أن يكون في الأعلى
app.use(express.json());
app.use(express.urlencoded({ extended: true })); // ← هذا السطر الجديد
app.use(cors({
    origin: ['http://localhost:3000', 'http://localhost:8080', 'http://127.0.0.1:5500'],
    methods: ['GET', 'POST'],
    credentials: true
}));

// Logging middleware
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
    next();
});

// Helper: sanitize filename for HTTP headers
function sanitizeFilename(filename) {
    if (typeof filename !== 'string') {
        filename = String(filename);
    }
    return filename
        .replace(/[^\x20-\x7E]/g, '_')   // Keep only printable ASCII
        .replace(/[<>:"/\\|?*]+/g, '_')
        .replace(/\s+/g, '_')
        .substring(0, 200)
        .trim()
        .replace(/^_+|_+$/g, '');
}

/**
 * Check if yt-dlp is installed
 */
async function checkYtDlpInstallation() {
    try {
        await execAsync('yt-dlp --version');
        console.log('✅ yt-dlp is installed and accessible');
        return true;
    } catch (error) {
        console.error('❌ yt-dlp is not installed or not accessible');
        console.error('Please install yt-dlp: pip install yt-dlp');
        return false;
    }
}

/**
 * Validate URL
 */
function isValidUrl(string) {
    try {
        const url = new URL(string);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

/**
 * Get video info using yt-dlp
 */
async function getVideoInfo(url) {
    return new Promise((resolve, reject) => {
        const args = [
            '--dump-json',
            '--no-playlist',
            '--no-warnings',
            '--ignore-errors',
            url
        ];

        const ytDlp = spawn('yt-dlp', args);
        let stdout = '';
        let stderr = '';

        ytDlp.stdout.on('data', (data) => {
            stdout += data.toString();
        });

        ytDlp.stderr.on('data', (data) => {
            stderr += data.toString();
        });

        ytDlp.on('close', (code) => {
            if (code === 0 && stdout.trim()) {
                try {
                    const jsonData = JSON.parse(stdout.trim());
                    resolve(jsonData);
                } catch (parseError) {
                    reject(new Error(`Failed to parse yt-dlp JSON output: ${parseError.message}`));
                }
            } else {
                reject(new Error(`yt-dlp failed with code ${code}: ${stderr || 'Unknown error'}`));
            }
        });

        ytDlp.on('error', (error) => {
            reject(new Error(`Failed to spawn yt-dlp: ${error.message}`));
        });

        setTimeout(() => {
            ytDlp.kill();
            reject(new Error('Request timeout: yt-dlp took too long to respond'));
        }, 30000);
    });
}

/**
 * Extract and format video info
 */
function extractVideoInfo(rawData) {
    const title = rawData.title || rawData.fulltitle || 'Unknown Title';
    const thumbnail = rawData.thumbnail || rawData.thumbnails?.[0]?.url || null;
    const duration = rawData.duration || null;
    const uploader = rawData.uploader || rawData.channel || 'Unknown';
    const uploadDate = rawData.upload_date || null;
    
    let formattedDuration = 'Unknown';
    if (duration) {
        const minutes = Math.floor(duration / 60);
        const seconds = duration % 60;
        formattedDuration = `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    const videoFormats = [];
    const audioFormats = [];

    if (rawData.formats && Array.isArray(rawData.formats)) {
        const videoQualityMap = new Map();
        rawData.formats
            .filter(format => format.vcodec && format.vcodec !== 'none' && format.url)
            .forEach(format => {
                const quality = format.height ? `${format.height}p` : (format.format_note || 'Unknown');
                const ext = format.ext || 'mp4';
                const filesize = format.filesize || format.filesize_approx || null;
                const key = `${quality}_${ext}`;
                if (!videoQualityMap.has(key) || 
                    (filesize && (!videoQualityMap.get(key).filesize || filesize < videoQualityMap.get(key).filesize))) {
                    videoQualityMap.set(key, {
                        quality,
                        ext,
                        url: format.url,
                        filesize,
                        fps: format.fps || null,
                        vcodec: format.vcodec,
                        acodec: format.acodec
                    });
                }
            });

        const qualityOrder = { '2160p': 4, '1440p': 3, '1080p': 2, '720p': 1, '480p': 0, '360p': -1, '240p': -2, '144p': -3 };
        videoFormats.push(...Array.from(videoQualityMap.values())
            .sort((a, b) => (qualityOrder[b.quality] || -10) - (qualityOrder[a.quality] || -10)));

        const audioQualityMap = new Map();
        rawData.formats
            .filter(format => format.acodec && format.acodec !== 'none' && format.url && (!format.vcodec || format.vcodec === 'none'))
            .forEach(format => {
                const ext = format.ext || 'mp3';
                const abr = format.abr || format.tbr || 128;
                const filesize = format.filesize || format.filesize_approx || null;
                if (!audioQualityMap.has(ext) || (abr > (audioQualityMap.get(ext).abr || 0))) {
                    audioQualityMap.set(ext, {
                        ext,
                        url: format.url,
                        abr,
                        filesize,
                        acodec: format.acodec
                    });
                }
            });

        audioFormats.push(...Array.from(audioQualityMap.values())
            .sort((a, b) => (b.abr || 0) - (a.abr || 0)));
    }

    return {
        title,
        thumbnail,
        duration: formattedDuration,
        uploader,
        uploadDate,
        formats: {
            video: videoFormats,
            audio: audioFormats
        },
        originalData: {
            id: rawData.id,
            webpage_url: rawData.webpage_url,
            view_count: rawData.view_count,
            like_count: rawData.like_count,
            description: rawData.description ? rawData.description.substring(0, 500) + '...' : null
        }
    };
}

/**
 * POST /api/process — get video metadata
 */
app.post('/api/process', async (req, res) => {
    const startTime = Date.now();
    try {
        const { url } = req.body;

        if (!url) {
            return res.status(400).json({ error: 'Missing required field: url', code: 'MISSING_URL' });
        }
        if (typeof url !== 'string') {
            return res.status(400).json({ error: 'URL must be a string', code: 'INVALID_URL_TYPE' });
        }
        if (!isValidUrl(url)) {
            return res.status(400).json({ error: 'Invalid URL format', code: 'INVALID_URL_FORMAT' });
        }

        console.log(`🔄 Processing video: ${url}`);
        const rawVideoData = await getVideoInfo(url);
        const processedData = extractVideoInfo(rawVideoData);
        const processingTime = Date.now() - startTime;

        console.log(`✅ Video processed successfully in ${processingTime}ms: ${processedData.title}`);

        res.json({
            success: true,
            data: processedData,
            processingTime: `${processingTime}ms`,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        const processingTime = Date.now() - startTime;
        console.error(`❌ Error processing video (${processingTime}ms):`, error.message);

        let statusCode = 500;
        let errorCode = 'PROCESSING_ERROR';

        if (error.message.includes('Unsupported URL') || error.message.includes('No video formats found')) {
            statusCode = 404;
            errorCode = 'VIDEO_NOT_FOUND';
        } else if (error.message.includes('timeout')) {
            statusCode = 408;
            errorCode = 'REQUEST_TIMEOUT';
        } else if (error.message.includes('Private video') || error.message.includes('not available')) {
            statusCode = 403;
            errorCode = 'VIDEO_UNAVAILABLE';
        }

        res.status(statusCode).json({
            success: false,
            error: 'Unable to fetch video information',
            details: process.env.NODE_ENV === 'development' ? error.message : undefined,
            code: errorCode,
            processingTime: `${processingTime}ms`,
            timestamp: new Date().toISOString()
        });
    }
});

/**
 * POST /api/download — stream file to client
 */
app.post('/api/download', async (req, res) => {
    const { url, format } = req.body;
    if (!url || !format || !['mp3', 'mp4'].includes(format)) {
        return res.status(400).json({ error: 'URL and format (mp3/mp4) are required' });
    }

    try {
        // Get title for filename
        const raw = await getVideoInfo(url);
        const title = sanitizeFilename(raw.title || 'video');
        const filename = `${title}.${format}`;
        const mimeType = format === 'mp3' ? 'audio/mpeg' : 'video/mp4';

        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Type', mimeType);

        // yt-dlp args
        const args = format === 'mp3'
            ? ['--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0', '-o', '-', url]
            : ['--format', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best', '--merge-output-format', 'mp4', '-o', '-', url];

        const ytDlp = spawn('yt-dlp', args);

        ytDlp.stdout.pipe(res);
        ytDlp.stderr.on('data', (data) => {
            console.warn('yt-dlp stderr:', data.toString());
        });

        ytDlp.on('close', (code) => {
            if (code !== 0 && !res.headersSent) {
                res.status(500).json({ error: 'Download failed' });
            }
        });

        req.on('close', () => {
            ytDlp.kill();
        });

    } catch (err) {
        console.error('Download error:', err.message);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Download failed' });
        }
    }
});

/**
 * Health check
 */
app.get('/api/health', async (req, res) => {
    try {
        const ytDlpAvailable = await checkYtDlpInstallation();
        res.json({
            status: 'healthy',
            timestamp: new Date().toISOString(),
            services: {
                server: 'running',
                ytdlp: ytDlpAvailable ? 'available' : 'unavailable'
            },
            version: '1.0.0',
            nodeVersion: process.version
        });
    } catch (error) {
        res.status(500).json({ status: 'unhealthy', error: error.message });
    }
});

/**
 * Root
 */
app.get('/', (req, res) => {
    res.json({
        name: 'VideoGrab API',
        version: '1.0.0',
        endpoints: {
            'POST /api/process': 'Get video info',
            'POST /api/download': 'Download video/audio'
        }
    });
});

/**
 * 404
 */
app.use('*', (req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
});

/**
 * Global error handler
 */
app.use((error, req, res, next) => {
    console.error('❌ Unhandled error:', error);
    res.status(500).json({ error: 'Internal server error' });
});

/**
 * Start server
 */
async function startServer() {
    try {
        const ytDlpAvailable = await checkYtDlpInstallation();
        app.listen(PORT, () => {
            console.log('\n🚀 VideoGrab API Server Started');
            console.log(`📡 Server running on http://localhost:${PORT}`);
            console.log(`✅ Ready to process videos!\n`);
        });
    } catch (error) {
        console.error('❌ Failed to start server:', error);
        process.exit(1);
    }
}

process.on('SIGINT', () => {
    console.log('\n🛑 Shutting down gracefully...');
    process.exit(0);
});

startServer();