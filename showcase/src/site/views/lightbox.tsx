'use client';

import { useRef } from 'react';

/** A figure that opens at full size in a dialog: charts are read by their small print. */
export function ZoomImage({
  src,
  width,
  height,
  alt,
  openLabel,
  closeLabel,
}: {
  src: string;
  width: number;
  height: number;
  alt: string;
  openLabel: string;
  closeLabel: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        type="button"
        className="zoom"
        aria-label={openLabel}
        onClick={() => dialog.current?.showModal()}
      >
        <img src={src} width={width} height={height} alt={alt} loading="lazy" decoding="async" />
      </button>
      <dialog
        ref={dialog}
        className="lightbox"
        aria-label={alt || openLabel}
        onClick={(event) => {
          // A click on the backdrop lands on the dialog itself; one on the image does not.
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <form method="dialog">
          <button type="submit" className="lightbox-close" aria-label={closeLabel}>
            ×
          </button>
        </form>
        <img src={src} width={width} height={height} alt={alt} loading="lazy" decoding="async" />
      </dialog>
    </>
  );
}
