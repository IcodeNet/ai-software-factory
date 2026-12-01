import express, { type Router } from 'express';
import { listPrTemplates } from './loader';

/** Read-only directory listing for the UI picker; mounted the same way costRouter is (see extraRouters). */
export function prTemplatesRouter(dir: string | undefined): Router {
  const router = express.Router();
  router.get('/pr-templates', (_req, res) => {
    res.json({ templates: dir === undefined ? [] : listPrTemplates(dir) });
  });
  return router;
}
