import React, { useEffect, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { getCachedPrivateImage, getPrivateImage } from '../../lib/privateImageService';

export interface ResolvedPrivateImageState {
  src: string | null;
  loading: boolean;
  error: boolean;
}

export function useResolvedPrivateImage(
  imageId?: string | null,
  legacyUrl?: string | null
): ResolvedPrivateImageState {
  const cleanId = typeof imageId === 'string' ? imageId.trim() : '';
  const cleanLegacy = typeof legacyUrl === 'string' ? legacyUrl.trim() : '';

  const [state, setState] = useState<ResolvedPrivateImageState>(() => {
    if (cleanId) {
      const cached = getCachedPrivateImage(cleanId);
      if (cached) {
        return { src: cached, loading: false, error: false };
      }
      return { src: null, loading: true, error: false };
    }
    if (cleanLegacy) {
      return { src: cleanLegacy, loading: false, error: false };
    }
    return { src: null, loading: false, error: false };
  });

  useEffect(() => {
    let cancelled = false;

    if (!cleanId) {
      setState({
        src: cleanLegacy || null,
        loading: false,
        error: false,
      });
      return;
    }

    const cached = getCachedPrivateImage(cleanId);
    if (cached) {
      setState({ src: cached, loading: false, error: false });
      return;
    }

    setState({ src: null, loading: true, error: false });

    getPrivateImage(cleanId)
      .then((dataUrl) => {
        if (!cancelled) {
          setState({ src: dataUrl, loading: false, error: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          if (cleanLegacy) {
            setState({ src: cleanLegacy, loading: false, error: false });
          } else {
            setState({ src: null, loading: false, error: true });
          }
        }
      });

    return () => {
      cancelled = true;
    };
  }, [cleanId, cleanLegacy]);

  return state;
}

interface PrivateImageProps extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  imageId?: string | null;
  legacyUrl?: string | null;
  fallbackText?: string;
  skeletonClassName?: string;
  errorClassName?: string;
  onResolved?: (resolvedUrl: string | null) => void;
}

export const PrivateImage: React.FC<PrivateImageProps> = ({
  imageId,
  legacyUrl,
  alt,
  className = '',
  fallbackText = 'Image not available',
  skeletonClassName,
  errorClassName,
  onResolved,
  ...imgProps
}) => {
  const { src, loading, error } = useResolvedPrivateImage(imageId, legacyUrl);

  useEffect(() => {
    onResolved?.(src);
  }, [src, onResolved]);

  if (loading) {
    return (
      <div
        className={
          skeletonClassName ||
          `animate-pulse bg-slate-200/90 flex items-center justify-center ${className}`
        }
        aria-label={`Loading ${alt || 'image'}`}
      />
    );
  }

  if (error || !src) {
    return (
      <div
        className={
          errorClassName ||
          `bg-slate-100 text-slate-400 flex flex-col items-center justify-center gap-1 p-2 text-center ${className}`
        }
      >
        <ImageOff className="w-4 h-4 shrink-0" />
        <span className="text-[10px] font-medium leading-tight">{fallbackText}</span>
      </div>
    );
  }

  return <img src={src} alt={alt} className={className} {...imgProps} />;
};
