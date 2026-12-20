/**
 * Crisp inline 14x14 stroke SVG icons for the Manual OCR Editor action toolbar, viewport bar,
 * pointer mode strip, and contextual area inspector (feature 025).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`) and scales cleanly
 * across light and dark shell themes via `currentColor`.
 */

import type { ReactNode } from 'react';

interface IconProps {
  className?: string;
}

function SvgIcon({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <svg
      className={className ? `mfbe-ocr-icon ${className}` : 'mfbe-ocr-icon'}
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export function OcrIconSave({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3 2.5h8l2.5 2.5v8.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
      <path d="M5.5 2.5v4h5v-4" />
      <path d="M5 13.5v-4h6v4" />
    </SvgIcon>
  );
}

export function OcrIconAddPages({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3 2.5h6.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
      <path d="M8 7v4M6 9h4" />
    </SvgIcon>
  );
}

export function OcrIconRotateCcw({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3.5 6.5a5 5 0 1 1 1 4.8" />
      <path d="M3.5 2.8v3.7h3.7" />
    </SvgIcon>
  );
}

export function OcrIconRotateCw({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M12.5 6.5a5 5 0 1 0-1 4.8" />
      <path d="M12.5 2.8v3.7H8.8" />
    </SvgIcon>
  );
}

export function OcrIconDeskew({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3 13 13 3" />
      <path d="M3 13h10" />
      <path d="M8.5 13a4.5 4.5 0 0 0-1.3-3.2" />
    </SvgIcon>
  );
}

export function OcrIconSplit({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <rect x="2" y="3" width="12" height="10" rx="1" />
      <path d="M8 2v12" strokeDasharray="2 2" />
    </SvgIcon>
  );
}

export function OcrIconCleanup({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3 13 9.5 6.5" />
      <path d="M10.5 3v2.5M9.25 4.25h2.5" />
      <path d="M13 7.5v2M12 8.5h2" />
      <path d="M5.5 3.5v2M4.5 4.5h2" />
    </SvgIcon>
  );
}

export function OcrIconAutoLayout({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <rect x="2.2" y="2.5" width="11.6" height="3.3" rx="0.7" />
      <rect x="2.2" y="7.4" width="5.4" height="6.1" rx="0.7" />
      <rect x="9.1" y="7.4" width="4.7" height="6.1" rx="0.7" />
    </SvgIcon>
  );
}

export function OcrIconTemplates({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <rect x="2.2" y="4.2" width="8.8" height="9.3" rx="1" />
      <path d="M5.2 4.2V2.8a1 1 0 0 1 1-1h6.6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-1.8" />
    </SvgIcon>
  );
}

export function OcrIconClear({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3.2 4.5h9.6" />
      <path d="M6 4.5V3.2a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.3" />
      <path d="M4.5 4.5l.7 8.5a1 1 0 0 0 1 .9h3.6a1 1 0 0 0 1-.9l.7-8.5" />
    </SvgIcon>
  );
}

export function OcrIconRecognize({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M2.5 5.2V3.5a1 1 0 0 1 1-1h1.7" />
      <path d="M10.8 2.5h1.7a1 1 0 0 1 1 1v1.7" />
      <path d="M13.5 10.8v1.7a1 1 0 0 1-1 1h-1.7" />
      <path d="M5.2 13.5H3.5a1 1 0 0 1-1-1v-1.7" />
      <path d="M5.2 8h5.6M5.2 10.4h3.8M5.2 5.6h5.6" />
    </SvgIcon>
  );
}

export function OcrIconGenerate({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3 2.8h7.5L13 5.3v7.9a.8.8 0 0 1-.8.8H3.8a.8.8 0 0 1-.8-.8V2.8Z" />
      <path d="M10.2 2.8v2.7H13" />
      <path d="M5.5 9.2 7.2 10.9 10.6 7.5" />
    </SvgIcon>
  );
}

export function OcrIconPointer({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3.5 2.5 12.2 8.2 8.4 9.1 6.7 13 3.5 2.5Z" />
    </SvgIcon>
  );
}

export function OcrIconCutVertical({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M8 2v12" strokeDasharray="2.2 1.8" />
      <path d="M4.5 5.5 2.2 8l2.3 2.5" />
      <path d="M11.5 5.5 13.8 8l-2.3 2.5" />
    </SvgIcon>
  );
}

export function OcrIconCutHorizontal({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M2 8h12" strokeDasharray="2.2 1.8" />
      <path d="M5.5 4.5 8 2.2l2.5 2.3" />
      <path d="M5.5 11.5 8 13.8l2.5-2.3" />
    </SvgIcon>
  );
}

export function OcrIconChevronLeft({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M10 3.5 5.5 8l4.5 4.5" />
    </SvgIcon>
  );
}

export function OcrIconChevronRight({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M6 3.5 10.5 8 6 12.5" />
    </SvgIcon>
  );
}

export function OcrIconPanelRight({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.2" />
      <path d="M9.5 2.8v10.4" />
    </SvgIcon>
  );
}

export function OcrIconPanelBottom({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.2" />
      <path d="M2 9.4h12" />
    </SvgIcon>
  );
}

export function OcrIconClose({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="m4.2 4.2 7.6 7.6M11.8 4.2l-7.6 7.6" />
    </SvgIcon>
  );
}

export function OcrIconStar({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="m8 2.3 1.7 3.5 3.8.5-2.75 2.7.65 3.8L8 11l-3.4 1.8.65-3.8L2.5 6.3l3.8-.5L8 2.3Z" />
    </SvgIcon>
  );
}

export function OcrIconInfo({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M8 7.4v3.4" />
      <path d="M8 5.1h.01" />
    </SvgIcon>
  );
}

export function OcrIconTrainFont({ className }: IconProps) {
  return (
    <SvgIcon className={className}>
      <path d="M3 13 6.5 3.5 10 13" />
      <path d="M4.2 10h4.6" />
      <path d="M12.2 3.2v3.6M10.4 5h3.6" />
    </SvgIcon>
  );
}
