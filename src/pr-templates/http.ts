import express, { type Router } from 'express';
import { requireReadToken } from '../events/http';
import { listPrTemplates } from './loader';

/** Read-only directory listing for the Setup picker, behind the read token like `/cost/summary`. Mount it through `prTemplatesRouters`. */
export function prTemplatesRouter(dir: string | undefined, readToken: string): Router {
  const router = express.Router();
  router.use('/pr-templates', requireReadToken(readToken));
  router.get('/pr-templates', (_req, res) => {
    res.json({ templates: dir === undefined ? [] : listPrTemplates(dir) });
  });
  return router;
}

/** No read token means no route, so `/pr-templates` answers 404 like `/jobs` does when EVENTS_READ_TOKEN is unset. */
export function prTemplatesRouters(dir: string | undefined, readToken: string | undefined): Router[] {
  return readToken === undefined ? [] : [prTemplatesRouter(dir, readToken)];
}
