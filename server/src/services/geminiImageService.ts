import fs from 'fs';
import path from 'path';

export const DEFAULT_GEMINI_IMAGE_MODEL = 'gemini-2.5-flash-image';

// Aspect ratios accepted by Gemini image models (imageConfig.aspectRatio)
const SUPPORTED_RATIOS: [string, number][] = [
  ['1:1', 1],
  ['2:3', 2 / 3],
  ['3:2', 3 / 2],
  ['3:4', 3 / 4],
  ['4:3', 4 / 3],
  ['4:5', 4 / 5],
  ['5:4', 5 / 4],
  ['9:16', 9 / 16],
  ['16:9', 16 / 9],
  ['21:9', 21 / 9],
];

/** Pick the supported aspect ratio closest to width/height (compared on a log scale). */
export function closestAspectRatio(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return '1:1';
  const target = Math.log(width / height);
  let best = SUPPORTED_RATIOS[0];
  for (const candidate of SUPPORTED_RATIOS) {
    if (Math.abs(Math.log(candidate[1]) - target) < Math.abs(Math.log(best[1]) - target)) {
      best = candidate;
    }
  }
  return best[0];
}

export interface ReferenceCharacter {
  name: string;
  description: string;
  /** Absolute file paths of reference photos, already validated by the caller. */
  imagePaths: string[];
}

export interface GeminiImageOptions {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  characters: ReferenceCharacter[];
  apiKey?: string;
  model?: string;
  savePath?: string;
  /** Opening instruction; defaults to drawing a comic panel. */
  task?: string;
}

export const PANEL_TASK = 'Draw a single comic book panel illustration.';
export const CONCEPT_TASK =
  'Draw a character concept sheet for a comic book: one full-body view of the character, standing, facing the viewer, friendly expression, on a plain light background.';

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

// Keep requests small: models follow a few strong references better than many.
const MAX_PHOTOS_PER_CHARACTER = 2;
const MAX_PHOTOS_TOTAL = 6;

export async function generateImageWithGemini(
  options: GeminiImageOptions
): Promise<{ imageUrl: string; savedPath?: string }> {
  const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Gemini API key is required for cloud image generation. Add it in Settings or set GEMINI_API_KEY.');
  }
  const model = options.model || process.env.GEMINI_IMAGE_MODEL || DEFAULT_GEMINI_IMAGE_MODEL;
  const aspectRatio = closestAspectRatio(options.width, options.height);

  const parts: any[] = [];
  let photosUsed = 0;
  const describedCharacters: string[] = [];

  for (const character of options.characters) {
    const photos = character.imagePaths
      .filter((p) => MIME_BY_EXT[path.extname(p).toLowerCase()] && fs.existsSync(p))
      .slice(0, Math.min(MAX_PHOTOS_PER_CHARACTER, MAX_PHOTOS_TOTAL - photosUsed));

    describedCharacters.push(`- ${character.name}: ${character.description}`);
    if (photos.length === 0) continue;

    parts.push({
      text: `Reference photo${photos.length > 1 ? 's' : ''} of ${character.name}. Keep this person's face, hair and likeness, drawn in the requested art style:`,
    });
    for (const photo of photos) {
      parts.push({
        inline_data: {
          mime_type: MIME_BY_EXT[path.extname(photo).toLowerCase()],
          data: fs.readFileSync(photo).toString('base64'),
        },
      });
    }
    photosUsed += photos.length;
  }

  const instructions = [
    options.task || PANEL_TASK,
    options.prompt,
    describedCharacters.length > 0 ? `Characters:\n${describedCharacters.join('\n')}` : '',
    'Do not draw speech bubbles, captions, lettering, panel borders or any text; dialogue is added separately.',
    options.negativePrompt ? `Avoid: ${options.negativePrompt}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  parts.push({ text: instructions });

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseModalities: ['TEXT', 'IMAGE'],
          imageConfig: { aspectRatio },
        },
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini image API error (${response.status}, model ${model}): ${errorText}`);
  }

  const data = await response.json();
  const candidate = data?.candidates?.[0];
  const responseParts: any[] = candidate?.content?.parts || [];
  const imagePart = responseParts.find((p) => p.inlineData?.data || p.inline_data?.data);
  if (!imagePart) {
    const text = responseParts.map((p) => p.text).filter(Boolean).join(' ');
    const reason = candidate?.finishReason || data?.promptFeedback?.blockReason;
    throw new Error(
      `Gemini returned no image${reason ? ` (reason: ${reason})` : ''}${text ? `: ${text}` : '.'}`
    );
  }

  const inline = imagePart.inlineData || imagePart.inline_data;
  const mimeType: string = inline.mimeType || inline.mime_type || 'image/png';
  const base64: string = inline.data;

  if (options.savePath) {
    // Use the extension matching what Gemini actually returned
    const ext = EXT_BY_MIME[mimeType] || '.png';
    const savedPath = options.savePath.replace(/\.[^.\\/]+$/, '') + ext;
    fs.mkdirSync(path.dirname(savedPath), { recursive: true });
    fs.writeFileSync(savedPath, Buffer.from(base64, 'base64'));
    return { imageUrl: savedPath, savedPath };
  }

  return { imageUrl: `data:${mimeType};base64,${base64}` };
}
