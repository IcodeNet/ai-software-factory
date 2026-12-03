import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prTemplatesRouter, prTemplatesRouters } from './http';

const READ_TOKEN = 'invented-read-1';
const AUTH = `Bearer ${READ_TOKEN}`;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-templates-http-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('prTemplatesRouter', () => {
  it('should list the template names in the configured directory', async () => {
    fs.writeFileSync(path.join(dir, 'compliance.md'), 'x');
    const app = express();
    app.use(prTemplatesRouter(dir, READ_TOKEN));

    const response = await request(app).get('/pr-templates').set('Authorization', AUTH);

    expect(response.body).toEqual({ templates: ['compliance'] });
  });

  it('should return no templates when no directory is configured', async () => {
    const app = express();
    app.use(prTemplatesRouter(undefined, READ_TOKEN));

    const response = await request(app).get('/pr-templates').set('Authorization', AUTH);

    expect(response.body).toEqual({ templates: [] });
  });

  it('should answer 401 when the read token is missing', async () => {
    const app = express();
    app.use(prTemplatesRouter(dir, READ_TOKEN));

    const response = await request(app).get('/pr-templates');

    expect([response.status, response.body]).toEqual([401, { error: 'invalid or missing read token' }]);
  });

  it('should answer 401 when the read token is wrong', async () => {
    const app = express();
    app.use(prTemplatesRouter(dir, READ_TOKEN));

    const response = await request(app).get('/pr-templates').set('Authorization', 'Bearer invented-wrong-1');

    expect(response.status).toBe(401);
  });
});

describe('prTemplatesRouters', () => {
  it('should mount no route, so the path answers 404, when no read token is set', async () => {
    const app = express();
    for (const router of prTemplatesRouters(dir, undefined)) app.use(router);

    const response = await request(app).get('/pr-templates');

    expect(response.status).toBe(404);
  });

  it('should mount the guarded route when a read token is set', async () => {
    const app = express();
    for (const router of prTemplatesRouters(dir, READ_TOKEN)) app.use(router);

    const response = await request(app).get('/pr-templates');

    expect(response.status).toBe(401);
  });
});
