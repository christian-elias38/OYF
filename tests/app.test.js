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
    expect(res.headers['pragma']).toBe('no-cache');
  });

  it('blocks unauthenticated access to protected endpoints', async () => {
    const protectedEndpoints = [
      ['get', '/api/auth/me'],
      ['get', '/api/users'],
      ['get', '/api/profiles'],
      ['get', '/api/duplicates'],
      ['get', '/api/reports'],
      ['get', '/api/audit-logs'],
    ];
    for (const [method, url] of protectedEndpoints) {
      const res = await request(app)[method](url);
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});
