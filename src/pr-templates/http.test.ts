import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prTemplatesRouter } from './http';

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
    app.use(prTemplatesRouter(dir));

    const response = await request(app).get('/pr-templates');

    expect(response.body).toEqual({ templates: ['compliance'] });
  });

  it('should return no templates when no directory is configured', async () => {
    const app = express();
    app.use(prTemplatesRouter(undefined));

    const response = await request(app).get('/pr-templates');

    expect(response.body).toEqual({ templates: [] });
  });
});
