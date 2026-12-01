import { requireSupportedNode } from './require-node';

/** Imported first by every entry point, so a Node that is too old stops with one plain line before anything else loads. */
requireSupportedNode();
