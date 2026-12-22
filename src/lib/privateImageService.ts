import {
  addDoc,
  collection,
  doc,
  getDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import { compressImageToBlob } from '../hooks/useImageUpload';

export type PrivateImageKind =
  | 'nid_front'
  | 'nid_back'
  | 'birth_certificate'
  | 'withdrawal_proof'
  | 'support_attachment';

export const MAX_PRIVATE_IMAGE_INPUT_BYTES = 30 * 1024 * 1024; // 30 MB
export const DEFAULT_PRIVATE_IMAGE_MAX_CHARS = 380_000; // ~250 KB binary JPEG base64
export const MAX_PRIVATE_IMAGE_SIDE_PX = 1280;

const ALLOWED_PRIVATE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);
const ALLOWED_PRIVATE_EXT_REGEX = /\.(jpe?g|png|webp)$/i;

const privateImageCache = new Map<string, string>();
const inFlightReads = new Map<string, Promise<string>>();

export function getCachedPrivateImage(id?: string | null): string | null {
  if (!id || typeof id !== 'string') return null;
  return privateImageCache.get(id.trim()) ?? null;
}

export function setCachedPrivateImage(id: string, dataUrl: string): void {
  if (id && dataUrl) {
    privateImageCache.set(id.trim(), dataUrl);
  }
}

export function validatePrivateImageFile(file: File): void {
  if (!file) {
    throw new Error('Please choose a valid JPEG, PNG, or WEBP image.');
  }

  const mime = (file.type || '').trim().toLowerCase();
  const hasAllowedMime = ALLOWED_PRIVATE_MIME_TYPES.has(mime);
  const hasAllowedExt =
    (!mime || mime === 'application/octet-stream') &&
    ALLOWED_PRIVATE_EXT_REGEX.test(file.name || '');

  if (!hasAllowedMime && !hasAllowedExt) {
    throw new Error('Only JPEG, PNG, or WEBP images are supported.');
  }

  if (file.size > MAX_PRIVATE_IMAGE_INPUT_BYTES) {
    throw new Error('This image is too large. Please choose a smaller photo.');
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read compressed image data.'));
      }
    };
    reader.onerror = () => reject(new Error('Could not read compressed image data.'));
    reader.readAsDataURL(blob);
  });
}

function recompressJpegDataUrl(
  dataUrl: string,
  maxLongestSide: number,
  quality: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w0 = Math.max(1, img.naturalWidth || img.width);
        const h0 = Math.max(1, img.naturalHeight || img.height);
        const longest = Math.max(w0, h0);
        const scale = longest > maxLongestSide ? maxLongestSide / longest : 1;
        const w = Math.max(1, Math.round(w0 * scale));
        const h = Math.max(1, Math.round(h0 * scale));

        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Image compression failed.'));
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);
        const out = canvas.toDataURL('image/jpeg', quality);
        canvas.width = 0;
        canvas.height = 0;
        resolve(out);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Could not decode image.'));
    img.src = dataUrl;
  });
}

export async function compressPrivateImageToDataUrl(
  file: File,
  maxChars: number = DEFAULT_PRIVATE_IMAGE_MAX_CHARS
): Promise<{ dataUrl: string; sizeChars: number }> {
  validatePrivateImageFile(file);

  const safeLimit = Math.min(Math.max(50_000, maxChars), 395_000);
  // Target binary size around ~65% of maxChars to allow ~33% base64 overhead
  const targetBinaryBytes = Math.floor(safeLimit * 0.65);

  const { blob } = await compressImageToBlob(file, {
    maxLongestSide: MAX_PRIVATE_IMAGE_SIDE_PX,
    initialQuality: 0.8,
    targetMaxBytes: targetBinaryBytes,
    mimeType: 'image/jpeg',
  });

  let dataUrl = await blobToDataUrl(blob);

  if (dataUrl.length > safeLimit) {
    const passes: Array<{ side: number; quality: number }> = [
      { side: 1280, quality: 0.62 },
      { side: 1120, quality: 0.54 },
      { side: 960, quality: 0.48 },
      { side: 800, quality: 0.42 },
      { side: 640, quality: 0.36 },
      { side: 512, quality: 0.32 },
    ];
    for (const pass of passes) {
      if (dataUrl.length <= safeLimit) break;
      dataUrl = await recompressJpegDataUrl(dataUrl, pass.side, pass.quality);
    }
  }

  if (!dataUrl || dataUrl.length > safeLimit) {
    throw new Error('This image is too large. Please choose a smaller photo.');
  }

  return {
    dataUrl,
    sizeChars: dataUrl.length,
  };
}

export interface SaveCompressedImageOptions {
  kind: PrivateImageKind;
  maxBytes?: number;
}

export async function saveCompressedImage(
  file: File,
  options: SaveCompressedImageOptions
): Promise<string> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Please sign in to upload verification images.');
  }

  const maxChars = options.maxBytes
    ? Math.min(options.maxBytes, DEFAULT_PRIVATE_IMAGE_MAX_CHARS)
    : DEFAULT_PRIVATE_IMAGE_MAX_CHARS;

  const { dataUrl, sizeChars } = await compressPrivateImageToDataUrl(file, maxChars);

  const docRef = await addDoc(collection(db, 'privateImages'), {
    ownerId: uid,
    kind: options.kind,
    dataUrl,
    sizeChars,
    createdAt: serverTimestamp(),
  });

  setCachedPrivateImage(docRef.id, dataUrl);
  return docRef.id;
}

export async function getPrivateImage(id: string): Promise<string> {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) {
    throw new Error('Image ID is missing.');
  }

  const cached = privateImageCache.get(cleanId);
  if (cached) {
    return cached;
  }

  const existingFlight = inFlightReads.get(cleanId);
  if (existingFlight) {
    return existingFlight;
  }

  const readPromise = (async () => {
    try {
      const snap = await getDoc(doc(db, 'privateImages', cleanId));
      if (!snap.exists()) {
        throw new Error('Image not available');
      }
      const dataUrl = snap.data()?.dataUrl;
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
        throw new Error('Image not available');
      }
      privateImageCache.set(cleanId, dataUrl);
      return dataUrl;
    } finally {
      inFlightReads.delete(cleanId);
    }
  })();

  inFlightReads.set(cleanId, readPromise);
  return readPromise;
}
