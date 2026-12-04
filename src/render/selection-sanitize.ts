import DOMPurify from 'dompurify';

export const SELECTION_PREVIEW_MAX_LENGTH = 20_000;

export const SELECTION_PREVIEW_SANITIZE_CONFIG = {
  FORBID_TAGS: [
    'img',
    'picture',
    'source',
    'video',
    'audio',
    'iframe',
    'object',
    'embed',
    'form',
    'input',
    'button',
    'textarea',
    'select',
    'option',
    'style',
    'link',
    'meta',
    'base',
  ],
  FORBID_ATTR: ['id', 'srcset'],
};

/** Sanitize HTML fragments shown in the selection action-pad preview. */
export function sanitizeSelectionPreview(html: string): string {
  const sanitized = DOMPurify.sanitize(html, SELECTION_PREVIEW_SANITIZE_CONFIG);
  return sanitized.length <= SELECTION_PREVIEW_MAX_LENGTH ? sanitized : '';
}
