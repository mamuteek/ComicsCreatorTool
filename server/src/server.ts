import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import multer from 'multer';
import { generateComicScriptWithGemini } from './services/geminiService.js';
import { generateImageWithLocalSd, checkSdHealth } from './services/sdService.js';
import {
  generateImageWithGemini,
  ReferenceCharacter,
  CONCEPT_TASK,
} from './services/geminiImageService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from server/ first, then the repo root (first file wins per variable)
dotenv.config({
  path: [path.resolve(__dirname, '../.env'), path.resolve(__dirname, '../../.env')],
});

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(__dirname, '../../data/projects');
const DEFAULT_SD_ENDPOINT = 'http://127.0.0.1:7860';

// Ensure data directory exists
fs.mkdirSync(DATA_DIR, { recursive: true });

// ----------------------------------------------------------------------------
// Input validation helpers
// ----------------------------------------------------------------------------

// Project/page/panel IDs become folder and file names, so only allow safe characters.
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const isSafeId = (value: unknown): value is string =>
  typeof value === 'string' && SAFE_ID.test(value);

const isHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

// Turn an "/uploads/<projectId>/characters/<file>" URL into a file path inside
// DATA_DIR. Anything else (other folders, traversal, remote URLs) returns null.
const UPLOAD_URL = /^\/uploads\/([A-Za-z0-9_-]{1,100})\/characters\/([A-Za-z0-9._-]{1,200})$/;
const resolveCharacterUpload = (url: unknown): string | null => {
  if (typeof url !== 'string') return null;
  const match = UPLOAD_URL.exec(url);
  if (!match || match[2].includes('..')) return null;
  const filePath = path.resolve(DATA_DIR, match[1], 'characters', match[2]);
  return filePath.startsWith(DATA_DIR + path.sep) ? filePath : null;
};

// Only accept requests from the local app. This blocks other websites open in
// the browser (CSRF) and DNS-rebinding attacks from reaching this API.
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

app.use((req, res, next) => {
  const host = req.headers.host || '';
  const origin = req.headers.origin;
  if (!LOCAL_HOST.test(host) || (origin && !LOCAL_ORIGIN.test(origin))) {
    return res.status(403).json({ error: 'Forbidden: requests are only accepted from the local app.' });
  }
  next();
});

app.use(cors({ origin: (origin, cb) => cb(null, !origin || LOCAL_ORIGIN.test(origin)) }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Serve uploaded images and generated panels statically
app.use('/uploads', express.static(DATA_DIR));

// Setup Multer for character reference photos
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // projectId is validated by validateProjectIdParam before multer runs
    const charDir = path.join(DATA_DIR, req.params.projectId, 'characters');
    fs.mkdirSync(charDir, { recursive: true });
    cb(null, charDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, 'ref-' + uniqueSuffix + IMAGE_EXTENSIONS[file.mimetype]);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (IMAGE_EXTENSIONS[file.mimetype]) {
      cb(null, true);
    } else {
      cb(new Error('Only PNG, JPEG, WebP or GIF images can be uploaded.'));
    }
  },
});

const validateProjectIdParam = (req: Request, res: Response, next: NextFunction) => {
  if (!isSafeId(req.params.projectId)) {
    return res.status(400).json({ error: 'Invalid project id' });
  }
  next();
};

// ----------------------------------------------------------------------------
// Projects API
// ----------------------------------------------------------------------------

// List all projects
app.get('/api/projects', (req, res) => {
  try {
    const dirs = fs.readdirSync(DATA_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);

    const projects = [];
    for (const dir of dirs) {
      const projPath = path.join(DATA_DIR, dir, 'project.json');
      if (fs.existsSync(projPath)) {
        try {
          const content = JSON.parse(fs.readFileSync(projPath, 'utf-8'));
          projects.push(content);
        } catch {}
      }
    }
    res.json(projects);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get single project
app.get('/api/projects/:id', (req, res) => {
  if (!isSafeId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid project id' });
  }
  const projPath = path.join(DATA_DIR, req.params.id, 'project.json');
  if (!fs.existsSync(projPath)) {
    return res.status(404).json({ error: 'Project not found' });
  }
  try {
    const content = JSON.parse(fs.readFileSync(projPath, 'utf-8'));
    res.json(content);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Save / update project
app.post('/api/projects', (req, res) => {
  try {
    const project = req.body;
    if (!project?.id) {
      return res.status(400).json({ error: 'Missing project id' });
    }
    if (!isSafeId(project.id)) {
      return res.status(400).json({ error: 'Invalid project id' });
    }

    // Never write API keys to disk; they stay in the browser's settings only.
    const toSave = { ...project };
    if (toSave.settings && typeof toSave.settings === 'object') {
      const { geminiApiKey, openaiApiKey, claudeApiKey, ...safeSettings } = toSave.settings;
      toSave.settings = safeSettings;
    }

    const projDir = path.join(DATA_DIR, project.id);
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, 'project.json'), JSON.stringify(toSave, null, 2), 'utf-8');
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Upload reference photo for character
app.post(
  '/api/projects/:projectId/characters/upload',
  validateProjectIdParam,
  upload.single('image'),
  (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No image uploaded' });
    }
    const relativeUrl = `/uploads/${req.params.projectId}/characters/${req.file.filename}`;
    res.json({ url: relativeUrl });
  }
);

// ----------------------------------------------------------------------------
// AI Services API
// ----------------------------------------------------------------------------

// Check Local SD connection health
app.get('/api/sd/health', async (req, res) => {
  const endpoint = (req.query.endpoint as string) || DEFAULT_SD_ENDPOINT;
  if (!isHttpUrl(endpoint)) {
    return res.status(400).json({ online: false, endpoint, error: 'Endpoint must be an http(s) URL' });
  }
  const isHealthy = await checkSdHealth(endpoint);
  res.json({ online: isHealthy, endpoint });
});

// Generate comic script with Gemini
app.post('/api/ai/script', async (req, res) => {
  try {
    const { storyOutline, characters, styleName, pageCount, apiKey } = req.body;
    const pages = await generateComicScriptWithGemini({
      storyOutline,
      characters,
      styleName,
      pageCount: pageCount || 4,
      apiKey,
    });
    res.json({ pages });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Generate a panel image with Local Stable Diffusion or Gemini (cloud)
app.post('/api/ai/generate-panel', async (req, res) => {
  try {
    const {
      prompt,
      negativePrompt,
      width,
      height,
      endpoint,
      projectId,
      pageId,
      panelId,
      backend,
      apiKey,
      imageModel,
      characters,
    } = req.body;
    const useCloud = backend === 'cloud';

    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Missing prompt' });
    }
    if (!useCloud && endpoint !== undefined && endpoint !== '' && !isHttpUrl(endpoint)) {
      return res.status(400).json({ error: 'SD endpoint must be an http(s) URL' });
    }
    if (imageModel !== undefined && imageModel !== '' && !/^[A-Za-z0-9._-]{1,100}$/.test(imageModel)) {
      return res.status(400).json({ error: 'Invalid image model name' });
    }

    let savePath: string | undefined;
    if (projectId && pageId && panelId) {
      if (!isSafeId(projectId) || !isSafeId(pageId) || !isSafeId(panelId)) {
        return res.status(400).json({ error: 'Invalid project, page or panel id' });
      }
      const panelDir = path.join(DATA_DIR, projectId, 'panels');
      fs.mkdirSync(panelDir, { recursive: true });
      savePath = path.join(panelDir, `page_${pageId}_panel_${panelId}_${Date.now()}.png`);
    }

    if (useCloud) {
      const referenceCharacters: ReferenceCharacter[] = (Array.isArray(characters) ? characters : [])
        .slice(0, 10)
        .map((c: any) => ({
          name: String(c?.name || 'Character').slice(0, 100),
          description: String(c?.description || '').slice(0, 1000),
          imagePaths: (Array.isArray(c?.referenceImages) ? c.referenceImages : [])
            .map(resolveCharacterUpload)
            .filter((p: string | null): p is string => p !== null),
        }));

      const result = await generateImageWithGemini({
        prompt,
        negativePrompt,
        width: Number(width) || 1,
        height: Number(height) || 1,
        characters: referenceCharacters,
        apiKey,
        model: imageModel || undefined,
        savePath,
      });

      const imageUrl = result.savedPath
        ? `/uploads/${projectId}/panels/${path.basename(result.savedPath)}`
        : result.imageUrl;
      return res.json({ imageUrl });
    }

    const result = await generateImageWithLocalSd({
      prompt,
      negativePrompt,
      width: width || 768,
      height: height || 768,
      endpoint: endpoint || undefined,
      savePath,
    });

    // If saved to disk, return the relative URL
    let finalUrl = result.imageUrl;
    if (savePath) {
      finalUrl = `/uploads/${projectId}/panels/${path.basename(savePath)}`;
    }

    res.json({ imageUrl: finalUrl, seed: result.seed });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Generate a character concept sheet. Saved next to the reference photos so it
// can itself be used as a reference image for panels.
app.post('/api/projects/:projectId/characters/concept', validateProjectIdParam, async (req, res) => {
  try {
    const { backend, apiKey, imageModel, endpoint, character, stylePrefix, negativePrompt } = req.body;
    const useCloud = backend === 'cloud';

    if (!character || typeof character.name !== 'string') {
      return res.status(400).json({ error: 'Missing character' });
    }
    if (!useCloud && endpoint !== undefined && endpoint !== '' && !isHttpUrl(endpoint)) {
      return res.status(400).json({ error: 'SD endpoint must be an http(s) URL' });
    }
    if (imageModel !== undefined && imageModel !== '' && !/^[A-Za-z0-9._-]{1,100}$/.test(imageModel)) {
      return res.status(400).json({ error: 'Invalid image model name' });
    }

    const name = String(character.name).slice(0, 100);
    const description = String(character.description || '').slice(0, 1000);
    const style = String(stylePrefix || '').slice(0, 1000);
    const charDir = path.join(DATA_DIR, req.params.projectId, 'characters');
    const savePath = path.join(charDir, `concept-${Date.now()}-${Math.round(Math.random() * 1e6)}.png`);

    let savedPath = savePath;
    if (useCloud) {
      const result = await generateImageWithGemini({
        task: CONCEPT_TASK,
        prompt: style ? `Art style: ${style}` : '',
        negativePrompt,
        width: 2,
        height: 3,
        characters: [
          {
            name,
            description,
            imagePaths: (Array.isArray(character.referenceImages) ? character.referenceImages : [])
              .map(resolveCharacterUpload)
              .filter((p: string | null): p is string => p !== null),
          },
        ],
        apiKey,
        model: imageModel || undefined,
        savePath,
      });
      savedPath = result.savedPath || savePath;
    } else {
      // Local SD can't use photos; describe the character in the prompt instead
      const prompt = [
        style,
        'character concept sheet, full body, standing, facing viewer, plain light background',
        `${name}, ${description}`,
      ]
        .filter(Boolean)
        .join(', ');
      await generateImageWithLocalSd({
        prompt,
        negativePrompt: [negativePrompt, 'multiple characters, text, cropped'].filter(Boolean).join(', '),
        width: 640,
        height: 896,
        endpoint: endpoint || undefined,
        savePath,
      });
    }

    res.json({ url: `/uploads/${req.params.projectId}/characters/${path.basename(savedPath)}` });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Return JSON for errors thrown by middleware (e.g. rejected uploads)
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const status = err instanceof multer.MulterError ? 400 : err.status || 400;
  res.status(status).json({ error: err.message || 'Request failed' });
});

app.listen(PORT, HOST, () => {
  console.log(`[ComicsCreator Server] Running on http://${HOST}:${PORT}`);
  console.log(`[ComicsCreator Server] Project storage: ${DATA_DIR}`);
});
