import { BadRequestException } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import sharp from 'sharp';

export const MAX_PRODUCT_IMAGES = 6;
export const MAX_PRODUCT_IMAGE_SIZE = 3 * 1024 * 1024; // 3 MB
export const ALLOWED_PRODUCT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
];

type DetectedFormat = 'image/jpeg' | 'image/png' | 'image/webp' | null;

function detectImageFormat(buffer: Buffer): DetectedFormat {
  if (!buffer || buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export const productImagesMulterOptions: MulterOptions = {
  limits: {
    fileSize: MAX_PRODUCT_IMAGE_SIZE,
    files: MAX_PRODUCT_IMAGES,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_PRODUCT_MIME_TYPES.includes(file.mimetype)) {
      cb(
        new BadRequestException(
          'Unsupported file type. Allowed formats: JPEG, PNG, WEBP',
        ),
        false,
      );
      return;
    }
    cb(null, true);
  },
};

export function validateProductImageFile(file?: Express.Multer.File): void {
  if (!file || !file.buffer) {
    throw new BadRequestException('Image file is required');
  }
  if (file.size > MAX_PRODUCT_IMAGE_SIZE) {
    throw new BadRequestException(
      'Each product image must not exceed 3 MB in size',
    );
  }
  if (!ALLOWED_PRODUCT_MIME_TYPES.includes(file.mimetype)) {
    throw new BadRequestException(
      'Unsupported file type. Allowed formats: JPEG, PNG, WEBP',
    );
  }
  const detected = detectImageFormat(file.buffer);
  if (!detected) {
    throw new BadRequestException(
      'File signature does not match a valid JPEG, PNG, or WEBP image',
    );
  }
  if (detected !== file.mimetype) {
    throw new BadRequestException(
      'File contents do not match the declared image type',
    );
  }
}

/**
 * Compresses & normalizes a validated product image to optimized WebP
 * (max width/height 1400px, auto-rotated by EXIF) for fast customer loads.
 */
export async function compressProductImage(
  inputBuffer: Buffer,
): Promise<{ buffer: Buffer; mimetype: 'image/webp'; sizeBytes: number }> {
  const compressed = await sharp(inputBuffer)
    .rotate()
    .resize({
      width: 1400,
      height: 1400,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 82, effort: 4 })
    .toBuffer();

  return {
    buffer: compressed,
    mimetype: 'image/webp',
    sizeBytes: compressed.length,
  };
}

export function slugifyProductTitle(title: string): string {
  const base = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'product';
}
