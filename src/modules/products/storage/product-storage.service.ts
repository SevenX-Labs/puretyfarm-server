import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

const PRODUCT_PREFIX = 'products';

@Injectable()
export class ProductStorageService {
  private readonly logger = new Logger(ProductStorageService.name);
  private readonly supabaseClient?: SupabaseClient;
  private readonly bucketName?: string;
  private readonly localUploadDir = path.resolve(
    process.cwd(),
    'uploads',
    'products',
  );

  constructor(private readonly configService: ConfigService) {
    const supabaseUrl =
      this.configService?.get<string>('SUPABASE_URL') ||
      process.env.SUPABASE_URL;
    const supabaseKey =
      this.configService?.get<string>('SUPABASE_SECRET_KEY') ||
      process.env.SUPABASE_SECRET_KEY;
    const bucket =
      this.configService?.get<string>('SUPABASE_STORAGE_BUCKET') ||
      process.env.SUPABASE_STORAGE_BUCKET;

    if (supabaseUrl && supabaseKey && bucket) {
      this.supabaseClient = createClient(supabaseUrl, supabaseKey, {
        auth: { persistSession: false },
      });
      this.bucketName = bucket;
    } else {
      this.logger.warn(
        'Supabase credentials not configured; using local storage fallback for products',
      );
      void this.ensureLocalDir(this.localUploadDir);
    }
  }

  private async ensureLocalDir(dir: string): Promise<void> {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (error) {
      this.logger.warn(
        `Failed to create local product upload dir: ${String(error)}`,
      );
    }
  }

  private assertSafePath(objectPath: string): void {
    if (
      !objectPath ||
      !objectPath.startsWith(`${PRODUCT_PREFIX}/`) ||
      objectPath.includes('..')
    ) {
      throw new Error('Refusing to operate on an untrusted product image path');
    }
  }

  async uploadProductImage(
    productId: string,
    compressedBuffer: Buffer,
    mimetype = 'image/webp',
  ): Promise<string> {
    const objectPath = `${PRODUCT_PREFIX}/${productId}/${Date.now()}-${randomUUID()}.webp`;

    if (this.supabaseClient && this.bucketName) {
      const { error } = await this.supabaseClient.storage
        .from(this.bucketName)
        .upload(objectPath, compressedBuffer, {
          contentType: mimetype,
          upsert: false,
        });

      if (error) {
        this.logger.error(`Supabase product upload failed: ${error.message}`);
        throw new Error(`Failed to upload product image: ${error.message}`);
      }
      return objectPath;
    }

    const productDir = path.join(this.localUploadDir, productId);
    await this.ensureLocalDir(productDir);
    await fs.writeFile(
      path.join(productDir, path.basename(objectPath)),
      compressedBuffer,
    );
    return objectPath;
  }

  async deleteProductImages(objectPaths: string[]): Promise<void> {
    const safePaths = objectPaths.filter((p) => {
      try {
        this.assertSafePath(p);
        return true;
      } catch {
        return false;
      }
    });
    if (safePaths.length === 0) return;

    if (this.supabaseClient && this.bucketName) {
      const { error } = await this.supabaseClient.storage
        .from(this.bucketName)
        .remove(safePaths);
      if (error) {
        this.logger.warn(
          `Supabase product image delete failed: ${error.message}`,
        );
      }
      return;
    }

    await Promise.all(
      safePaths.map(async (objectPath) => {
        try {
          const rel = objectPath.slice(`${PRODUCT_PREFIX}/`.length);
          await fs.unlink(path.join(this.localUploadDir, rel));
        } catch {
          // Ignore missing local files
        }
      }),
    );
  }

  async createSignedUrl(
    objectPath: string,
    expiresInSeconds = 3600,
  ): Promise<string | null> {
    try {
      this.assertSafePath(objectPath);
    } catch {
      return null;
    }

    if (this.supabaseClient && this.bucketName) {
      const { data, error } = await this.supabaseClient.storage
        .from(this.bucketName)
        .createSignedUrl(objectPath, expiresInSeconds);
      if (error || !data?.signedUrl) {
        this.logger.warn(
          `Signed URL generation failed for ${objectPath}: ${error?.message ?? 'unknown'}`,
        );
        return null;
      }
      return data.signedUrl;
    }

    return `/uploads/${objectPath}`;
  }
}
