import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';

describe('app basics', () => {
  const app = createApp();

  it('returns a JSON 404 for unknown API routes', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('marks API responses as no-store', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
