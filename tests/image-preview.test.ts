import { describe, expect, it } from 'vitest';
import { imageMimeType, isBinaryPreview, isDocument, isImage } from '../src/lib/paths';

describe('image file types', () => {
  it('recognizes every format the webview decodes, regardless of case', () => {
    for (const path of [
      'photo.png',
      'anim.APNG',
      'a.jpg',
      'b.JPEG',
      'c.gif',
      'd.webp',
      'e.avif',
      'f.bmp',
      'g.ico',
      'diagram.svg',
    ])
      expect(isImage(path), path).toBe(true);
  });

  it('rejects formats the webview cannot decode and non-image documents', () => {
    for (const path of ['scan.tiff', 'photo.heic', 'notes.md', 'paper.pdf', 'photo'])
      expect(isImage(path), path).toBe(false);
  });

  it('previews images and PDFs as-is, never as editable source', () => {
    expect(isBinaryPreview('scan.png')).toBe(true);
    expect(isBinaryPreview('paper.pdf')).toBe(true);
    expect(isBinaryPreview('paper.typ')).toBe(false);
    expect(isBinaryPreview('notes.md')).toBe(false);
  });

  it('includes images among documents that can be opened', () => {
    expect(isDocument('figure.svg')).toBe(true);
    expect(isDocument('table.csv')).toBe(false);
  });

  it('maps extensions to the MIME type the frame uses to decode bytes', () => {
    expect(imageMimeType('figure.SVG')).toBe('image/svg+xml');
    expect(imageMimeType('photo.jpeg')).toBe('image/jpeg');
    expect(imageMimeType('icon.ico')).toBe('image/x-icon');
    expect(imageMimeType('photo')).toBe('application/octet-stream');
  });
});
