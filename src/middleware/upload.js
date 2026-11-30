import { env } from '../config/env.js';
import { AppError, badRequest } from '../utils/errors.js';

const ALLOWED_SIGNATURES = [
  { mime: 'application/pdf', ext: '.pdf', check: (b) => b.subarray(0, 5).toString('ascii') === '%PDF-' },
  {
    mime: 'image/png',
    ext: '.png',
    check: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  { mime: 'image/jpeg', ext: '.jpg', check: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/webp',
    ext: '.webp',
    check: (b) => b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP',
  },
  {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: '.docx',
    check: (b, orig) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && /\.docx$/i.test(orig || ''),
  },
  {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: '.xlsx',
    check: (b, orig) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && /\.xlsx$/i.test(orig || ''),
  },
];

export function detectAllowedFile(buffer, originalName, declaredMime) {
  for (const sig of ALLOWED_SIGNATURES) {
    if (sig.check(buffer, originalName)) {
      return { mime: sig.mime, ext: sig.ext };
    }
  }
  // Allow plain UTF-8 text or CSV only if declared as text/plain or text/csv and contains no null bytes or HTML tags
  if ((declaredMime === 'text/plain' || declaredMime === 'text/csv') && !buffer.includes(0)) {
    const sample = buffer.subarray(0, 1024).toString('utf8').toLowerCase();
    if (!sample.includes('<html') && !sample.includes('<script')) {
      return { mime: declaredMime, ext: declaredMime === 'text/csv' ? '.csv' : '.txt' };
    }
  }
  return null;
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        reject(new AppError(413, 'FILE_TOO_LARGE', `Upload exceeds ${env.MAX_UPLOAD_MB} MB limit`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}

function parseHeaderParams(line) {
  const params = {};
  for (const part of line.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    let v = part.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    params[k] = v;
  }
  return params;
}

/**
 * Lightweight, zero-dependency RFC 7578 multipart/form-data parser.
 * Attaches `req.uploadedFile` and `req.formFields`.
 */
export async function parseSingleFileUpload(req, res, next) {
  try {
    const contentType = req.headers['content-type'] || '';
    const maxBytes = env.maxUploadBytes + 64 * 1024;
    const raw = await readRawBody(req, maxBytes);

    if (!contentType.includes('multipart/form-data')) {
      return next(badRequest('INVALID_CONTENT_TYPE', 'Expected multipart/form-data'));
    }

    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    if (!boundaryMatch) {
      return next(badRequest('MISSING_BOUNDARY', 'Multipart boundary missing'));
    }
    const boundary = Buffer.from(`--${boundaryMatch[1] || boundaryMatch[2]}`);
    const fields = {};
    let uploadedFile = null;

    let pos = raw.indexOf(boundary);
    while (pos !== -1) {
      pos += boundary.length;
      if (raw.subarray(pos, pos + 2).toString() === '--') break; // final boundary
      if (raw.subarray(pos, pos + 2).toString() === '\r\n') pos += 2;

      const headerEnd = raw.indexOf('\r\n\r\n', pos);
      if (headerEnd === -1) break;

      const headerText = raw.subarray(pos, headerEnd).toString('utf8');
      const bodyStart = headerEnd + 4;
      const nextBoundary = raw.indexOf(boundary, bodyStart);
      if (nextBoundary === -1) break;

      // Strip trailing \r\n before boundary
      const bodyEnd = nextBoundary - 2;
      const partBody = raw.subarray(bodyStart, Math.max(bodyStart, bodyEnd));

      const headers = {};
      for (const hline of headerText.split('\r\n')) {
        const colon = hline.indexOf(':');
        if (colon > 0) {
          headers[hline.slice(0, colon).trim().toLowerCase()] = hline.slice(colon + 1).trim();
        }
      }
      const disp = parseHeaderParams(headers['content-disposition'] || '');
      if (disp.filename !== undefined) {
        if (!uploadedFile) {
          uploadedFile = {
            fieldName: disp.name || 'file',
            originalName: disp.filename.replace(/[/\\]/g, '_').slice(0, 255) || 'upload.bin',
            declaredMime: (headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase(),
            buffer: partBody,
          };
        }
      } else if (disp.name) {
        fields[disp.name] = partBody.toString('utf8');
      }

      pos = nextBoundary;
    }

    if (!uploadedFile || uploadedFile.buffer.length === 0) {
      return next(badRequest('FILE_REQUIRED', 'No non-empty file provided'));
    }
    if (uploadedFile.buffer.length > env.maxUploadBytes) {
      return next(new AppError(413, 'FILE_TOO_LARGE', `File exceeds ${env.MAX_UPLOAD_MB} MB limit`));
    }

    req.uploadedFile = uploadedFile;
    req.formFields = fields;
    return next();
  } catch (err) {
    return next(err);
  }
}
